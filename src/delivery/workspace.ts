import { randomUUID } from 'node:crypto';
import { readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withHookStateLock } from '../hooks/operation-lock.js';
import {
  applyPreparedWorkspaceHooks,
  inspectWorkspaceHookOperation,
  prepareWorkspaceHooks,
  projectHookBatch,
  type ProjectHooks,
  recoverWorkspaceHooks,
  type WorkspaceHookReconciliation,
} from '../hooks/workspace.js';
import type { LayoutTarget } from '../layout/adapter.js';
import { applyLayout, planLayout, type LayoutChangeSet, type LayoutInput } from '../layout/plan.js';
import { prepareMcp, type McpPolicy, type NormalizedMcpInput } from '../layout/prepared-mcp.js';
import { layoutAdapterRegistry } from '../layout/registry.js';
import { planSharedMcpLayout, stageSharedMcpLayout } from '../layout/shared-mcp.js';
import { collectSelectedContent, type SkillSelection } from '../layout/skill-activation.js';
import { findPendingLayoutTransactions, layoutParticipant, type LayoutMutations } from './durable-layout.js';
import { captureManifest, type Manifest, type TransactionParticipant } from './manifest.js';
import { planExclusions, type GitExcludeIntentV1 } from './exclude-intent.js';
import {
  entry,
  location,
  readLog,
  rootIdentity,
  statOf,
  STORAGE,
  layoutReconciliationProof,
} from './layout-journal.js';

export interface WorkspaceInput
  extends Pick<LayoutInput, 'root' | 'skills' | 'subagents' | 'rules' | 'sharedDirs' | 'env'> {
  targets: readonly LayoutTarget[];
  servers: readonly NormalizedMcpInput[];
  policy?: McpPolicy;
  selection?: SkillSelection;
  hooks?: ProjectHooks;
  gitExclude?: boolean;
}
type Changes = Pick<LayoutChangeSet, 'writes' | 'removes' | 'assertCurrent'>;

function exclusive<T>(root: string, run: () => Promise<T>) {
  const dir = entry(root, STORAGE.split(path.sep).join('/'));
  return withHookStateLock(dir, run);
}

function workspaceParticipant(
  root: string,
  host?: TransactionParticipant,
  apply?: (io: LayoutMutations) => void,
  persist?: (io: LayoutMutations) => void,
  hooks = false,
  exclude?: GitExcludeIntentV1,
) {
  const layout = layoutParticipant(root, apply, persist, {
    host: !!host,
    hooks,
    exclude,
    prepare: (id) => host?.prepare(id),
  });
  return {
    ...layout,
    id: host ? 'pack-layout-host-v1' : layout.id,
    async beforeCommit(id: string) {
      await layout.beforeCommit(id);
      await host?.commit(id);
    },
    async finish(id: string, decision: 'commit' | 'rollback') {
      if (decision === 'rollback') await host?.rollback(id);
      await layout.finish(id, decision);
    },
  };
}
/** Planning reads sources and destination snapshots. No output is published until apply. */
export async function prepareWorkspace(input: WorkspaceInput) {
  return prepareWorkspaceLayout(input);
}

function planBindings(
  root: string,
  previous: Manifest['moduleBindings'] = {},
  bindings: Manifest['moduleBindings'],
) {
  if (!bindings) return [];
  const names = new Set([...Object.keys(previous), ...Object.keys(bindings)]);
  return [...names].map((name) => {
    const rel = `.agents/modules/${name}`;
    const before = Object.hasOwn(previous, name) ? previous[name] : null;
    const after = Object.hasOwn(bindings, name) ? bindings[name] : null;
    const check = () => {
      const file = entry(root, rel);
      const stat = statOf(file);
      if (!stat) return null;
      if (!stat.isSymbolicLink() || readlinkSync(file) !== before)
        throw Error(`Unmanaged or edited module binding: ${name}`);
      return before;
    };
    const observed = check();
    return {
      rel,
      after,
      changed: observed !== after,
      stage(io: LayoutMutations) {
        if (check() !== observed) throw Error(`Stale module binding: ${name}`);
        io.bind(path.join(root, rel), after);
      },
    };
  });
}

export async function prepareWorkspaceLayout(
  input: WorkspaceInput,
  bindings?: Readonly<Record<string, string>>,
  assertInputs?: () => void,
) {
  if (!path.isAbsolute(input.root)) throw TypeError('Expected absolute workspace root');
  const root = realpathSync(input.root);
  const identity = rootIdentity(root);
  const pending = inspectWorkspaceHookOperation({ root, stateLocation: 'agents' });
  if (pending.pending || findPendingLayoutTransactions(root).length)
    throw Error('Recover the pending operation first');
  const saved = captureManifest(root);
  const next: Manifest = { version: 1, targets: {} };
  const links = planBindings(root, saved.manifest.moduleBindings, bindings);
  const moduleBindings = bindings ?? saved.manifest.moduleBindings;
  if (moduleBindings) next.moduleBindings = moduleBindings;
  const targets = new Set(input.targets);
  if (targets.size !== input.targets.length || [...targets].some((t) => !layoutAdapterRegistry.get(t)))
    throw Error('Invalid target selection');
  const skills = collectSelectedContent(input.skills, input.selection ?? { requiredSkills: new Set() });
  const catalog = prepareMcp(input.servers, input.targets, input.policy);
  // Unified Grok uses the same native files and ownership as Cursor.
  if (targets.has('grok')) {
    const grok = catalog.native.get('grok')!;
    if (
      targets.has('cursor') &&
      (!isDeepStrictEqual(grok, catalog.native.get('cursor')) ||
        !isDeepStrictEqual(input.policy?.native?.cursor ?? {}, input.policy?.native?.grok ?? {}))
    )
      throw Error('Conflicting Cursor and Grok settings');
    catalog.native.set('cursor', grok);
    targets.delete('grok');
    targets.add('cursor');
  }
  const changes: Changes[] = [];
  const diagnostics = [];
  for (const target of new Set([...targets, ...(Object.keys(saved.manifest.targets) as LayoutTarget[])])) {
    const enabled = targets.has(target);
    const plan = planLayout({
      root,
      target,
      scope: target === 'claude' ? 'resources' : 'all',
      skills: enabled ? skills : [],
      sharedDirs: enabled ? input.sharedDirs : [],
      subagents: enabled ? input.subagents : [],
      rules: enabled ? input.rules : [],
      env: input.env,
      servers: enabled ? catalog.native.get(target)! : [],
      mcp: enabled
        ? input.policy?.native?.[target === 'cursor' && input.targets.includes('grok') ? 'grok' : target]
        : undefined,
    });
    const result = await applyLayout(plan, saved.manifest.targets[target], {
      stage: (change) => {
        changes.push(change);
      },
    });
    diagnostics.push(...result.diagnostics);
    if (enabled) next.targets[target] = result.state;
  }
  if (targets.has('claude') || saved.manifest.shared) {
    const shared = await stageSharedMcpLayout(
      planSharedMcpLayout({ root, servers: targets.has('claude') ? catalog.shared : [], env: input.env }),
      saved.manifest.shared ? { kind: 'current', state: saved.manifest.shared } : { kind: 'empty' },
    );
    changes.push(shared);
    diagnostics.push(...shared.diagnostics);
    if (targets.has('claude')) next.shared = shared.state;
  }
  const hooks =
    input.hooks && Object.keys(input.hooks).length
      ? prepareWorkspaceHooks(projectHookBatch(root, input.hooks))
      : null;
  const exclude = input.gitExclude ? await planExclusions(root, next, input.hooks) : undefined;
  const stage = (io: LayoutMutations) => {
    saved.assertCurrent();
    assertInputs?.();
    for (const change of changes) change.assertCurrent();
    for (const link of links) link.stage(io);
    for (const change of changes) {
      for (const file of change.removes) io.remove(path.join(root, file));
      for (const file of change.writes)
        io.write(
          path.join(root, file.path),
          file.content,
          file.secure ? 0o600 : file.executable === undefined ? null : file.executable ? 0o755 : 0o644,
        );
    }
  };
  const persist = (io: LayoutMutations) => {
    saved.assertCurrent();
    io.write(saved.file, JSON.stringify(next, null, 2) + '\n', 0o600);
  };
  let used = false;
  return {
    writes: [
      ...changes.flatMap((change) => change.writes.map((file) => file.path)),
      ...links.filter((link) => link.changed && link.after).map((link) => link.rel),
    ],
    removes: [
      ...changes.flatMap((change) => change.removes),
      ...links.filter((link) => link.changed && !link.after).map((link) => link.rel),
    ],
    diagnostics,
    hooksChanged: hooks?.changed ?? false,
    excludedFromShared: catalog.excludedFromShared,
    async apply(host?: TransactionParticipant) {
      if (used) throw Error('Workspace plan already used');
      used = true;
      if (rootIdentity(root) !== identity) throw Error('Layout root changed');
      return exclusive(root, async () => {
        if (
          inspectWorkspaceHookOperation({ root, stateLocation: 'agents' }).pending ||
          findPendingLayoutTransactions(root).length
        )
          throw Error('Recover the pending operation first');
        const peer = workspaceParticipant(root, host, stage, persist, !!hooks, exclude);
        if (hooks) await applyPreparedWorkspaceHooks(hooks, peer);
        else {
          const id = randomUUID();
          try {
            await peer.stage(id);
            await peer.beforeCommit(id);
            peer.confirm(id);
          } catch (error) {
            await peer.finish(id, 'rollback');
            throw error;
          }
          await peer.finish(id, 'commit');
        }
        return next;
      });
    },
  };
}
export async function applyWorkspace(input: WorkspaceInput, host?: TransactionParticipant) {
  return (await prepareWorkspace(input)).apply(host);
}

export function inspectRecovery(root: string) {
  const hooks = inspectWorkspaceHookOperation({ root, stateLocation: 'agents', evidence: true });
  const layouts = findPendingLayoutTransactions(root);
  const orphan = hooks.pending && hooks.reconciliation;
  return {
    hooks,
    layouts,
    ...(orphan &&
      layouts.some((row) => row.operationId === orphan.operationId && row.ready) && {
        participantSha256: layoutReconciliationProof(root, orphan.operationId),
      }),
  };
}
export async function recoverWorkspace(
  root: string,
  host?: TransactionParticipant,
  reconcile?: WorkspaceHookReconciliation,
) {
  root = realpathSync(root);
  const pending = inspectRecovery(root);
  if (!pending.hooks.pending && !pending.layouts.length) return false;
  return exclusive(root, async () => {
    const { hooks, layouts } = inspectRecovery(root);
    if (!hooks.pending) {
      if (!layouts.length) return false;
      if (layouts.length !== 1 || reconcile) throw Error('Ambiguous independent layout recovery');
      const [{ operationId }] = layouts;
      const log = readLog(root, operationId, location(root, operationId));
      if (log.hooks) throw Error('Original hook operation required');
      if (log.host !== !!host) throw Error('Original host participant required');
      await workspaceParticipant(root, host).finish(operationId, log.committed ? 'commit' : 'rollback');
      return true;
    }
    await recoverWorkspaceHooks(
      { root, stateLocation: 'agents', targets: hooks.targets, reconcile },
      workspaceParticipant(root, host),
    );
    return true;
  });
}
