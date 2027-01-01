import { layoutAdapterRegistry, rulesDir } from '../layout/registry.js';
import type { Manifest } from './manifest.js';
import type { ProjectHooks } from '../hooks/workspace.js';
import {
  type GitExcludeIntentChange,
  type GitExcludeIntentDelta,
  type GitExcludeIntentV1,
} from './exclude-intent.js';
import { inspectGitExclude, type GitExcludeRule } from './git-exclude.js';

export type GitExcludePlanEntry = {
  key: string;
  pattern: string;
  action: 'ensure' | 'remove';
};

const internal = new Map([
  ['pack.layout-transactions', '/.agents/layout-transactions/'],
  ['pack.promptopack', '/.agents/promptopack/'],
  ['pack.manifest', '/.agents/manifest.json'],
]);

export function projectRules(manifest: Manifest, hooks?: ProjectHooks) {
  const rules: GitExcludePlanEntry[] = Array.from(internal, ([key, pattern]) => ({
    key,
    pattern,
    action: 'ensure',
  }));
  if (manifest.moduleBindings)
    rules.push({
      key: 'pack.modules',
      pattern: '/.agents/modules/',
      action: Object.keys(manifest.moduleBindings).length ? 'ensure' : 'remove',
    });
  for (const adapter of layoutAdapterRegistry.list()) {
    const { target, hooks: native } = adapter;
    if (target === 'grok') continue; // Cursor owns the shared files.
    const state = manifest.targets[target];
    const outputs = [...Object.keys(state?.files ?? {}), ...Object.keys(state?.serverKeys ?? {})];
    if (target === 'claude' && manifest.shared && Object.keys(manifest.shared.serverKeys).length)
      outputs.push(adapter.configPath);
    if (state?.agentResets?.length && adapter.agentResetAddress) outputs.push(adapter.agentResetAddress.path);
    const paths = {
      skills: adapter.skillsDir,
      agents: adapter.agentsDir,
      rules: rulesDir(target),
      config: adapter.configPath,
      resets: adapter.agentResetAddress?.path,
    };
    for (const [kind, rel] of Object.entries(paths)) {
      if (!rel) continue;
      const active = outputs.some((file) => file === rel || file.startsWith(rel + '/'));
      rules.push({ key: `pack.${target}.${kind}`, pattern: `/${rel}`, action: active ? 'ensure' : 'remove' });
    }
    if (native && hooks && Object.hasOwn(hooks, target)) {
      const entries = hooks[target as keyof ProjectHooks];
      rules.push({
        key: `pack.${target}.hooks`,
        pattern: `/${native.path}`,
        action: entries?.length ? 'ensure' : 'remove',
      });
    }
  }
  return rules;
}

export async function buildGitExcludeChanges(
  checkout: string,
  planEntries: readonly GitExcludePlanEntry[],
): Promise<GitExcludeIntentChange[]> {
  const byKey = new Map<string, GitExcludePlanEntry>();
  for (const entry of planEntries) {
    const existing = byKey.get(entry.key);
    if (existing) {
      if (existing.pattern !== entry.pattern || existing.action !== entry.action) {
        throw new Error(`Conflicting exclude rules: ${entry.key}`);
      }
      continue;
    }
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(entry.key) || !/^\/[^\0\r\n]+$/.test(entry.pattern)) {
      throw new Error(`Invalid exclude rule: ${entry.key}`);
    }
    byKey.set(entry.key, entry);
  }
  const rules: GitExcludeRule[] = [...byKey.values()].map((e) => ({
    owner: 'workspace',
    key: e.key,
    pattern: e.pattern,
  }));
  if (!rules.length) return [];
  const inspected = await inspectGitExclude(checkout, rules);
  if (inspected.status === 'refused') {
    throw new Error(`Git exclude conflict: ${inspected.code} / ${inspected.reason}`);
  }
  const changes: GitExcludeIntentChange[] = [];
  for (const row of inspected.rules) {
    const spec = byKey.get(row.rule.key)!;
    // Preserve unconfirmed foreign/legacy lines and missing peer pairs during removal.
    if (spec.action === 'remove' && row.before !== 'owned') continue;
    changes.push({
      rule: { owner: 'workspace', key: row.rule.key, pattern: row.rule.pattern },
      expected: row.before,
      action: spec.action,
    });
  }
  return changes;
}

export function inverseGitExcludeChanges(
  intent: GitExcludeIntentV1,
  deltas: readonly GitExcludeIntentDelta[] = intent.applied,
) {
  const byKey = new Map(intent.changes.map((c) => [c.rule.key, c]));
  const inverse: GitExcludeIntentChange[] = [];
  for (const delta of deltas) {
    const change = byKey.get(delta.key);
    if (!change) throw new Error(`No rollback rule for key: ${delta.key}`);
    if (delta.before === 'absent' && delta.after === 'owned') {
      inverse.push({ rule: change.rule, expected: 'owned', action: 'remove' });
    } else if (delta.before === 'owned' && delta.after === 'absent') {
      inverse.push({ rule: change.rule, expected: 'absent', action: 'ensure' });
    }
  }
  return inverse;
}

export async function reconcileAppliedGitExcludeDeltas(
  checkout: string,
  intent: GitExcludeIntentV1,
): Promise<GitExcludeIntentDelta[]> {
  if (!intent.changes.length) return [];
  const inspected = await inspectGitExclude(
    checkout,
    intent.changes.map((c) => c.rule),
  );
  if (inspected.status === 'refused') {
    throw new Error(`Cannot reconcile Git exclude: ${inspected.code} / ${inspected.reason}`);
  }
  const pending: GitExcludeIntentDelta[] = [];
  for (const [i, change] of intent.changes.entries()) {
    const delta = intent.applied.find((item) => item.key === change.rule.key);
    if (!delta) continue;
    const current = inspected.rules[i].before;
    if (current === delta.after) pending.push(delta);
    else if (current !== delta.before) throw Error(`Edited exclude rule: ${delta.key}`);
  }
  return pending;
}

export async function verifyGitExcludePostState(checkout: string, intent: GitExcludeIntentV1) {
  if (!intent.changes.length) return;
  const inspected = await inspectGitExclude(
    checkout,
    intent.changes.map((c) => c.rule),
  );
  if (inspected.status === 'refused') {
    throw new Error(`Cannot verify Git exclude after operation: ${inspected.code} / ${inspected.reason}`);
  }
  for (const [i, change] of intent.changes.entries()) {
    const actual = inspected.rules[i].before;
    const expectedAfter =
      change.action === 'ensure' ? (change.expected === 'foreign' ? 'foreign' : 'owned') : 'absent';
    if (actual !== expectedAfter) {
      throw new Error(`Unexpected Git exclude state: ${change.rule.key} / ${expectedAfter} / ${actual}`);
    }
  }
}

export async function verifyGitExcludeRevertedState(
  checkout: string,
  intent: GitExcludeIntentV1,
  deltas: readonly GitExcludeIntentDelta[],
) {
  if (!deltas.length) return;
  const byKey = new Map(intent.changes.map((c) => [c.rule.key, c]));
  const rules = deltas.map((d) => byKey.get(d.key)!.rule);
  const inspected = await inspectGitExclude(checkout, rules);
  if (inspected.status === 'refused') {
    throw new Error(`Cannot verify reverted Git exclude: ${inspected.code} / ${inspected.reason}`);
  }
  for (const [i, delta] of deltas.entries()) {
    const actual = inspected.rules[i].before;
    if (actual !== delta.before) {
      throw new Error(`Unexpected reverted Git exclude state: ${delta.key} / ${delta.before} / ${actual}`);
    }
  }
}
