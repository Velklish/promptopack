import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { LayoutTarget } from '../layout/adapter.js';
import { sha256 } from '../layout/fs.js';
import { confirmedHookIntents, prepareHookDocument } from './hook-delivery.js';
import { checkHostPath, snapshot, type TargetChange } from './hook-journal.js';
import {
  findHookOperation,
  inspectOrphanedHookOperation,
  reconcileOrphanedHookOperation,
  recoverHookOperation,
  recoverWithParticipant,
  withAccountLock,
  type WorkspaceParticipant,
} from './hook-operation.js';
import type { HookTarget as CommandTarget } from './hook-plan.js';
import type { WorkspaceHookStateScope } from './options.js';
import { hookStatePaths, hookStateScope } from './state-location.js';
import {
  accountScope,
  canonicalAccountHome,
  commandTargets,
  findAccountOperation,
  locations,
  prepareSelection,
  type EvidencePart,
  type WorkspaceHookBatchScope,
  type WorkspaceHookEvidence,
  type WorkspaceHookResolution,
  type WorkspaceHookScope,
} from './workspace.js';

type RecoveryScope = WorkspaceHookScope | WorkspaceHookBatchScope;

export interface WorkspaceHookReconciliationEvidence {
  operationId: string;
  evidence: readonly WorkspaceHookEvidence[];
  participantRequired: boolean;
  supported: boolean;
}

export type PendingWorkspaceHooks =
  | { pending: false; blockedBy?: 'another-project' }
  | {
      pending: true;
      targets: LayoutTarget[];
      accountScoped?: true;
      reconciliation?: WorkspaceHookReconciliationEvidence;
    };

export function inspectWorkspaceHookOperation(
  input: WorkspaceHookStateScope & { accountHome?: string; evidence?: boolean },
): PendingWorkspaceHooks {
  const { accountHome, evidence, stateLocation } = input;
  const account = canonicalAccountHome(accountHome);
  const { base, local, checkLocation } = hookStatePaths(input);
  checkLocation();
  const {
    directory: localDirectory,
    pointers: [pointer],
  } = hookStateScope(local);
  const raw = snapshot(pointer);
  // A workspace pointer describes the selection; it never supplies a filesystem destination.
  let recorded: { pointers: readonly string[]; targets: readonly string[] } | null = null;
  if (raw !== null) {
    let ref;
    try {
      ref = JSON.parse(raw);
    } catch {
      throw new Error('Invalid workspace operation pointer');
    }
    if (!ref || !Array.isArray(ref.pointers) || !Array.isArray(ref.targets))
      throw new Error('Invalid workspace operation pointer');
    recorded = ref;
  } else {
    recorded = findHookOperation(localDirectory, [pointer]);
    if (!recorded && account) {
      const shared = accountScope({ directory: localDirectory, pointers: [pointer] }, account);
      const pending = findAccountOperation(shared);
      if (pending && pending.pointers[0] !== pointer) return { pending: false, blockedBy: 'another-project' };
      recorded = pending;
    }
  }
  if (!recorded) return { pending: false };
  if (recorded.pointers[0] !== pointer || recorded.pointers.length > 2)
    throw new Error('Unexpected workspace operation scope');
  if (
    account &&
    recorded.pointers.length === 2 &&
    recorded.pointers[1] !==
      accountScope({ directory: localDirectory, pointers: [pointer] }, account).pointers[1]
  )
    throw new Error('Hook operation account does not match');
  const targets = commandTargets.filter((target) =>
    recorded.targets.includes(path.join(local, target, 'ownership.json')),
  );
  if (!targets.length) throw new Error('Unrecognized workspace operation targets');
  const accountScoped = recorded.pointers.length === 2;
  let reconciliation;
  if (evidence) {
    if (accountScoped && !account) throw new Error('Expected the original hook account');
    const context = recoveryContext(
      { root: base, stateLocation },
      targets,
      accountScoped ? account : undefined,
    );
    const orphan = inspectOrphanedHookOperation(context.scope);
    if (orphan)
      reconciliation = {
        operationId: orphan.id,
        evidence: readEvidence(context.parts).map((row) => row.evidence),
        participantRequired: typeof orphan.participant === 'string',
        supported: orphan.participant !== undefined,
      };
  }
  return {
    pending: true,
    targets,
    ...(accountScoped && { accountScoped: true }),
    ...(reconciliation && { reconciliation }),
  };
}

function recoveryContext(
  input: WorkspaceHookStateScope,
  targets: readonly LayoutTarget[],
  account: string | undefined,
) {
  if (!targets.length || new Set(targets).size !== targets.length)
    throw new TypeError('Expected distinct hook targets');
  const selections = [...targets].sort().map((target) => locations({ ...input, target }));
  const parts = selections.flatMap(({ local, native, target, document, state }) => {
    const selected: { target: CommandTarget; part: EvidencePart; file: string }[] = [
      { target, part: 'document', file: document },
      { target, part: 'ownership', file: state },
    ];
    if (native.preferencePath)
      selected.push({ target, part: 'preferences', file: native.preferencePath(local) });
    return selected;
  });
  return {
    scope: accountScope({ ...selections[0].scope, targets: parts.map((part) => part.file) }, account),
    parts,
    selections,
  };
}

function readEvidence(parts: ReturnType<typeof recoveryContext>['parts']) {
  return parts.map(({ file, target, part }) => {
    const before = snapshot(file);
    return { file, before, evidence: { target, part, sha256: before === null ? null : sha256(before) } };
  });
}

function reconcileWorkspaceHooks(
  input: WorkspaceHookBatchScope,
  account: string | undefined,
  peer?: WorkspaceParticipant,
) {
  const proof = input.reconcile;
  if (
    !proof ||
    !Array.isArray(proof.evidence) ||
    !Array.isArray(proof.documents) ||
    Object.keys(proof).some(
      (key) => !['operationId', 'evidence', 'documents', 'participantSha256'].includes(key),
    )
  )
    throw new TypeError('Expected complete hook reconciliation evidence');
  const pending = inspectWorkspaceHookOperation({ ...input, accountHome: account });
  if (!pending.pending || Boolean(pending.accountScoped) !== Boolean(account))
    throw new Error('Expected a matching pending hook operation');
  const { scope, parts, selections } = recoveryContext(input, input.targets, account);
  const orphan = inspectOrphanedHookOperation(scope);
  if (!orphan || orphan.participant === undefined || orphan.id !== proof.operationId)
    throw new Error('Reconciliation operation proof does not match');
  if (
    orphan.participant !== (peer?.id ?? null) ||
    (peer &&
      (!peer.verifyReconciliation ||
        typeof proof.participantSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(proof.participantSha256))) ||
    (!peer && proof.participantSha256 !== undefined)
  )
    throw new Error('Reconciliation requires verified evidence from the original participant');
  const images = readEvidence(parts);
  if (
    !isDeepStrictEqual(
      images.map((row) => row.evidence),
      proof.evidence,
    )
  )
    throw new Error('Hook reconciliation evidence does not match protected targets');
  if (proof.documents.length !== selections.length)
    throw new Error('Reconciliation requires every selected hook document');
  const updates = new Map<string, TargetChange>();
  for (const { base: root, target, document, state } of selections) {
    const decisions = proof.documents.filter((row) => row?.target === target);
    if (decisions.length !== 1) throw new Error('Reconciliation requires one decision per hook target');
    const decision: WorkspaceHookResolution = decisions[0];
    const location = { target, document, state };
    if (decision.action === 'accept') {
      if (Object.keys(decision).length !== 2) throw new Error('Unexpected hook reconciliation fields');
      const intents = confirmedHookIntents(location);
      const result = prepareHookDocument({ ...location, intents });
      if (result.changes.some((change) => change.before !== change.after))
        throw new Error('Current hook ownership is inconsistent');
      for (const change of result.changes) updates.set(change.file, change);
      continue;
    }
    if (peer) throw new Error('An external operation requires acceptance of the verified current hook state');
    if (Object.keys(decision).length !== 3) throw new Error('Unexpected hook reconciliation fields');
    const common = {
      root,
      target,
      stateLocation: input.stateLocation,
      enabled: true,
      mode: 'ownership',
    } as const;
    const selection =
      decision.action === 'release' && Array.isArray(decision.owners)
        ? { ...common, hooks: [], release: decision.owners }
        : decision.action === 'restore' && Array.isArray(decision.hooks)
          ? { ...common, hooks: decision.hooks, restore: decision.hooks.map((hook) => hook?.owner) }
          : undefined;
    if (!selection) throw new Error('Invalid hook reconciliation decision');
    for (const change of prepareSelection(selection, true).changes) updates.set(change.file, change);
  }
  const changes = images.map(({ file, before }) => {
    const update = updates.get(file);
    if (update && update.before !== before) throw new Error('Protected target changed during reconciliation');
    return update ?? { file, before, after: before };
  });
  return withAccountLock(account, scope, () => reconcileOrphanedHookOperation(scope, changes, proof, peer));
}

export function recoverWorkspaceHooks(input: RecoveryScope): void;

export function recoverWorkspaceHooks(input: RecoveryScope, participant: WorkspaceParticipant): Promise<void>;

export function recoverWorkspaceHooks(
  input: RecoveryScope,
  participant?: WorkspaceParticipant,
): void | Promise<void> {
  const account = 'targets' in input ? canonicalAccountHome(input.accountHome) : undefined;
  if ('targets' in input && input.reconcile !== undefined)
    return reconcileWorkspaceHooks(input, account, participant);
  if (account) inspectWorkspaceHookOperation({ ...input, accountHome: account });
  const { scope } = recoveryContext(input, 'targets' in input ? input.targets : [input.target], account);
  if ('targets' in input && input.hostPaths?.length) {
    if (!participant) throw new Error('Host paths require the original transaction participant');
    for (const file of input.hostPaths) {
      checkHostPath(scope.root, account, file);
      scope.targets.push(file);
    }
  }
  if (participant) return withAccountLock(account, scope, () => recoverWithParticipant(scope, participant));
  withAccountLock(account, scope, () => recoverHookOperation(scope));
}
