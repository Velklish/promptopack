import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { LayoutTarget } from '../layout/adapter.js';
import { sha256 } from '../layout/fs.js';
import { layoutAdapterRegistry } from '../layout/registry.js';
import { format, isHookTarget, type HookFormat } from './format.js';
import { inspectHookOwnership, prepareHookDocument, verifyHookDocument } from './hook-delivery.js';
import {
  checkHostPath,
  snapshot,
  UnsafeHookPathError,
  type ExternalHookChange,
  type TargetChange,
} from './hook-journal.js';
import {
  assertHookOperationIdle,
  commitHookOperation,
  commitWithParticipant,
  findHookOperation,
  hookOperationPending,
  withAccountLock,
  type WorkspaceParticipant,
} from './hook-operation.js';
import type { HookTarget as CommandTarget } from './hook-plan.js';
import type { WorkspaceHookDiagnostic, WorkspaceHookStateScope, WorkspacePreferences } from './options.js';
import { hookStatePaths, hookStateScope } from './state-location.js';
import {
  hookPreimages,
  WorkspaceHookVerificationError,
  type WorkspaceHookVerification,
} from './verification.js';
export { migrateWorkspaceHookState } from './migration.js';
export type { WorkspaceHookStateMigration } from './migration.js';
export { inspectWorkspaceHookOperation, recoverWorkspaceHooks } from './recovery.js';
export type { PendingWorkspaceHooks, WorkspaceHookReconciliationEvidence } from './recovery.js';

export interface WorkspaceHook {
  owner: string;
  event: string;
  command: string;
  group?: string;
  matcher?: string;
  timeout?: number;
}

export interface WorkspaceHookScope extends WorkspaceHookStateScope {
  target: LayoutTarget;
}

export interface WorkspaceHookInput extends WorkspaceHookScope {
  enabled: boolean;
  hooks: readonly WorkspaceHook[];
  mode?: 'ownership';
  release?: readonly string[];
  restore?: readonly string[];
  legacy?: { documentSha256: string; hooks: readonly WorkspaceHook[]; preferences?: WorkspacePreferences };
  preferences?: WorkspacePreferences;
}

export type WorkspaceHookVerificationInput = WorkspaceHookScope & {
  wanted?: Pick<WorkspaceHookInput, 'enabled' | 'hooks'>;
};

export interface WorkspaceHookResult {
  changed: boolean;
  shifted: boolean;
  diagnostics?: readonly WorkspaceHookDiagnostic[];
}

export interface WorkspaceHookBatch extends WorkspaceHookStateScope {
  selections: readonly Omit<WorkspaceHookInput, keyof WorkspaceHookStateScope>[];
  accountHome?: string;
}

type HostPlan = (input: { root: string; local: string; changes: readonly TargetChange[] }) => {
  changes: TargetChange[];
  steps: ExternalHookChange[];
  checkSource(): void;
};

export const commandTargets = layoutAdapterRegistry
  .list()
  .map(({ target }) => target)
  .filter(isHookTarget);

export type ProjectHooks = Partial<Record<CommandTarget, readonly WorkspaceHook[]>>;
export function projectHookBatch(root: string, hooks: ProjectHooks): WorkspaceHookBatch {
  const selections = commandTargets
    .filter((target) => Object.hasOwn(hooks, target))
    .map((target) => ({
      target,
      enabled: true,
      hooks: hooks[target]!,
    }));
  if (Object.keys(hooks).length !== selections.length) throw Error('Unsupported project hook target');
  return { root, stateLocation: 'agents', selections };
}

export type EvidencePart = 'document' | 'ownership' | 'preferences';

export interface WorkspaceHookEvidence {
  target: CommandTarget;
  part: EvidencePart;
  sha256: string | null;
}

export type WorkspaceHookResolution =
  | { target: CommandTarget; action: 'accept' }
  | { target: CommandTarget; action: 'release'; owners: readonly string[] }
  | { target: CommandTarget; action: 'restore'; hooks: readonly WorkspaceHook[] };

export interface WorkspaceHookReconciliation {
  operationId: string;
  evidence: readonly WorkspaceHookEvidence[];
  documents: readonly WorkspaceHookResolution[];
  participantSha256?: string;
}

export interface WorkspaceHookBatchScope extends WorkspaceHookStateScope {
  targets: readonly LayoutTarget[];
  accountHome?: string;
  hostPaths?: readonly string[];
  reconcile?: WorkspaceHookReconciliation;
}

export function locations(input: WorkspaceHookScope) {
  const { target } = input;
  if (!isHookTarget(target)) throw new TypeError('Unsupported workspace command hook target');
  const { base, local, checkLocation } = hookStatePaths(input);
  checkLocation();
  const native = format(target);
  const document = path.join(base, native.path);
  const state = path.join(local, target, 'ownership.json');
  return {
    base,
    local,
    native,
    target,
    document,
    state,
    scope: { ...hookStateScope(local), root: base, targets: [document, state], checkLocation },
  };
}

function hookEntries(native: HookFormat, wanted: Pick<WorkspaceHookInput, 'enabled' | 'hooks'>) {
  if (typeof wanted.enabled !== 'boolean' || !Array.isArray(wanted.hooks))
    throw new TypeError('Expected enabled flag and hook list');
  return wanted.hooks.map((h) => {
    if (
      !h ||
      ![h.owner, h.event, h.command].every((v) => typeof v === 'string' && v.length) ||
      (h.matcher !== undefined && typeof h.matcher !== 'string') ||
      (h.timeout !== undefined && (!Number.isSafeInteger(h.timeout) || h.timeout <= 0)) ||
      (!native.namedGroups && Object.hasOwn(h, 'group')) ||
      Object.keys(h).some((k) => !['owner', 'event', 'command', 'matcher', 'timeout', 'group'].includes(k))
    )
      throw new TypeError('Invalid workspace hook');
    const entry = native.entry(h.owner, h.event, h.command, h.matcher, h.group);
    if (h.timeout !== undefined) entry.callback.timeout = h.timeout;
    return entry;
  });
}

export function prepareSelection(input: WorkspaceHookInput, reconciling = false) {
  if (
    Object.keys(input).some(
      (k) =>
        ![
          'root',
          'stateLocation',
          'target',
          'enabled',
          'hooks',
          'mode',
          'release',
          'restore',
          'legacy',
          'preferences',
        ].includes(k),
    )
  )
    throw new TypeError('Unknown workspace hook field');
  for (const list of [input.release, input.restore])
    if (
      list !== undefined &&
      (!Array.isArray(list) ||
        list.some((v) => typeof v !== 'string' || !v) ||
        new Set(list).size !== list.length)
    )
      throw new TypeError('Invalid hook owner selection');
  const { base, local, native, target, document, state, scope } = locations(input);
  const intents = hookEntries(native, input);
  const images = hookPreimages(input.root, base, [document, state], scope.checkLocation);
  const [beforeDocument, beforeState] = images.bytes;
  const ownershipOnly = input.mode === 'ownership';
  if (
    input.mode !== undefined &&
    (!ownershipOnly ||
      !input.enabled ||
      input.legacy ||
      input.preferences ||
      !(input.release?.length || input.restore?.length) ||
      intents.length !== (input.restore?.length ?? 0) ||
      intents.some((intent) => !input.restore?.includes(intent.owner)) ||
      new Set(intents.map((intent) => intent.owner)).size !== intents.length)
  )
    throw new TypeError('Ownership changes require only the selected release owners and restore definitions');
  if (!reconciling) assertHookOperationIdle(scope);
  let legacy;
  if (input.legacy && beforeState === null) {
    const raw = beforeDocument;
    if (raw === null || sha256(raw) !== input.legacy.documentSha256)
      throw new Error('Legacy hook snapshot changed');
    legacy = { document: raw, entries: hookEntries(native, { enabled: true, hooks: input.legacy.hooks }) };
  }
  const wanted = input.preferences;
  if (wanted && !native.preferences) throw new Error('Unsupported hook preferences for target');
  const projection = wanted && native.preferences?.(local, wanted, legacy && input.legacy?.preferences);
  const { changes, shifted } = prepareHookDocument(
    {
      target,
      document,
      state,
      intents: input.enabled ? intents : [],
      ownershipOnly,
      legacy,
      release: input.release,
      restore: input.restore,
      projectDocument: projection?.projectDocument,
    },
    beforeDocument,
    beforeState,
  );
  if (projection) changes.push(projection.change());
  else if (native.preferencePath) {
    const file = native.preferencePath(local),
      before = snapshot(file);
    changes.push({ file, before, after: before });
  }
  images.assertCurrent();
  return {
    local,
    scope,
    changes,
    images,
    shifted,
    diagnostics: projection?.diagnostics ?? [],
  };
}

function prepare(input: WorkspaceHookInput | WorkspaceHookBatch, optionalHostPlan?: HostPlan) {
  if (!input || typeof input !== 'object') throw new TypeError('Invalid workspace hook input');
  const batch = 'selections' in input ? input : undefined;
  if (
    batch &&
    (!Array.isArray(batch.selections) ||
      Object.keys(batch).some((k) => !['selections', 'root', 'accountHome', 'stateLocation'].includes(k)))
  )
    throw new TypeError('Invalid workspace hook batch');
  const selections = batch
    ? batch.selections.map((s) => {
        if (Object.hasOwn(s, 'stateLocation')) throw new TypeError('Select the state location once per batch');
        return { ...s, root: batch.root, stateLocation: batch.stateLocation };
      })
    : [input as WorkspaceHookInput];
  if (!selections.length || new Set(selections.map((s) => s.target)).size !== selections.length)
    throw new TypeError('Expected distinct hook targets');
  const account = canonicalAccountHome(batch?.accountHome);
  if (account) {
    const shared = accountScope(locations(selections[0]).scope, account);
    const pending = findAccountOperation(shared);
    if (pending && pending.pointers[0] !== shared.pointers[0])
      throw new Error('Account hook operation pending in another project');
  }
  const plans = [...selections]
    .sort((a, b) => a.target.localeCompare(b.target))
    .map((selection) => prepareSelection(selection));
  const { local, scope: first } = plans[0];
  const changes = plans.flatMap((p) => p.changes);
  const preimages = plans.map((p) => p.images);
  const host = optionalHostPlan?.({ root: first.root, local, changes: structuredClone(changes) });
  const steps =
    host?.steps.map((step) => ({
      files: [...step.files],
      retain: step.retain && [...step.retain],
      run: step.run.bind(step),
      verify: step.verify.bind(step),
      verifyFailure: step.verifyFailure?.bind(step),
    })) ?? [];
  for (const { file, before, after } of host?.changes ?? []) {
    const check = () => checkHostPath(first.root, account, file);
    const base = check();
    const images = hookPreimages(base, base, [file], check);
    if (images.bytes[0] !== before) throw new WorkspaceHookVerificationError('stale-snapshot');
    changes.push({ file, before, after });
    preimages.push(images);
  }
  const scope = {
    ...accountScope(first, account),
    targets: changes.map((row) => row.file),
    checkSource: host?.checkSource.bind(host),
    checkDirectories: () => preimages.forEach((images) => images.assertDirectories()),
    checkPreimages: () => preimages.forEach((images) => images.assertCurrent()),
  };
  assertHookOperationIdle(scope);
  const diagnostics = plans.flatMap((p) => p.diagnostics);
  return {
    changes,
    steps,
    scope,
    account,
    result: {
      changed: steps.length > 0 || changes.some((row) => row.before !== row.after),
      shifted: plans.some((p) => p.shifted),
      ...(diagnostics.length ? { diagnostics } : {}),
    },
  };
}

export function canonicalAccountHome(home?: string) {
  if (home === undefined) return undefined;
  if (!path.isAbsolute(home)) throw new TypeError('Absolute hook account home required');
  return realpathSync(home);
}

export function accountScope<T extends { pointers: string[]; directory: string }>(scope: T, home?: string): T {
  if (!home) return scope;
  const privateRoot = path.join(home, '.promptopack', 'account-hooks');
  return {
    ...scope,
    directory: path.join(privateRoot, 'transaction'),
    pointers: [...scope.pointers, path.join(privateRoot, 'pending')],
  };
}

export function findAccountOperation(scope: { pointers: readonly string[]; directory: string }) {
  const accountPointer = scope.pointers[1];
  const pending = findHookOperation(scope.directory, [accountPointer]);
  if (pending && (pending.pointers.length !== 2 || pending.pointers[1] !== accountPointer))
    throw new Error('Unexpected account hook operation scope');
  return pending;
}

declare const prepared: unique symbol;

export interface PreparedWorkspaceHooks extends WorkspaceHookResult {
  readonly [prepared]: true;
}

export interface PreparedWorkspaceHookResult extends WorkspaceHookResult {}

const plans = new WeakMap<PreparedWorkspaceHooks, ReturnType<typeof prepare>>();

export function prepareWorkspaceHooks(
  input: WorkspaceHookInput | WorkspaceHookBatch,
  optionalHostPlan?: HostPlan,
): PreparedWorkspaceHooks {
  const state = prepare(input, optionalHostPlan);
  const token = Object.freeze({ ...state.result }) as PreparedWorkspaceHooks;
  plans.set(token, state);
  return token;
}

export function planWorkspaceHooks(input: WorkspaceHookInput | WorkspaceHookBatch): WorkspaceHookResult {
  return prepare(input).result;
}

export async function applyPreparedWorkspaceHooks(
  token: PreparedWorkspaceHooks,
  participant: WorkspaceParticipant,
): Promise<PreparedWorkspaceHookResult> {
  const plan = plans.get(token);
  if (!plan) throw new Error('Expected an unused prepared workspace hook plan');
  plans.delete(token);
  await withAccountLock(plan.account, plan.scope, () =>
    commitWithParticipant(plan.scope, plan.changes, plan.steps, participant),
  );
  return plan.result;
}

export function applyWorkspaceHooks(input: WorkspaceHookInput | WorkspaceHookBatch): WorkspaceHookResult {
  const { scope, changes, result, account } = prepare(input);
  if (result.changed) withAccountLock(account, scope, () => commitHookOperation(scope, changes));
  return result;
}

export function inspectWorkspaceHookOwnership(input: WorkspaceHookScope) {
  const { scope, target, document, state } = locations(input);
  assertHookOperationIdle(scope);
  return inspectHookOwnership({ target, document, state });
}

export function verifyWorkspaceHookOwnership(input: WorkspaceHookVerificationInput): WorkspaceHookVerification {
  if (!isHookTarget(input.target)) return { status: 'conflict', code: 'unsupported-target' };
  let location;
  try {
    location = locations(input);
  } catch (error) {
    return {
      status: 'conflict',
      code:
        error instanceof UnsafeHookPathError || error instanceof TypeError
          ? 'unsafe-state-location'
          : 'unreadable-state',
    };
  }
  const { base, native, scope, document, state } = location;
  const root = input.root;
  const wanted = input.wanted && hookEntries(native, input.wanted);
  try {
    if (hookOperationPending(scope)) return { status: 'conflict', code: 'pending-operation' };
    const images = hookPreimages(root, base, [document, state], scope.checkLocation);
    const [raw, receipt] = images.bytes;
    if (receipt === null) return { status: 'missing-receipt' };
    const result = verifyHookDocument(location, raw, receipt, input.wanted?.enabled === false ? [] : wanted);
    const assertCurrent = () => {
      try {
        if (!hookOperationPending(scope)) {
          images.assertCurrent();
          return;
        }
      } catch {
        /* The verified scope or its preimages are no longer available. */
      }
      throw new WorkspaceHookVerificationError('stale-snapshot');
    };
    assertCurrent();
    return { ...result, assertCurrent };
  } catch (error) {
    if (error instanceof UnsafeHookPathError) return { status: 'conflict', code: 'unsafe-state-location' };
    if (error instanceof WorkspaceHookVerificationError && error.code !== 'stale-snapshot')
      return { status: 'conflict', code: error.code };
    return { status: 'conflict', code: 'unreadable-state' };
  }
}
