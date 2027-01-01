import { isDeepStrictEqual } from 'node:util';
import { commandTargets, type ProjectHooks } from '../hooks/workspace.js';
import {
  assertPathsIgnored,
  assertPathsNotTracked,
  inspectGitCheckout,
  type GitCheckoutInfo,
} from './checkout.js';
import {
  buildGitExcludeChanges,
  inverseGitExcludeChanges,
  projectRules,
  reconcileAppliedGitExcludeDeltas,
  verifyGitExcludePostState,
  verifyGitExcludeRevertedState,
} from './exclude-plan.js';
import { applyGitExcludeChanges } from './git-exclude.js';
import type { Manifest } from './manifest.js';

export type GitExcludeIntentRule = { owner: 'workspace'; key: string; pattern: string };
export interface GitExcludeIntentChange {
  rule: GitExcludeIntentRule;
  expected: 'absent' | 'owned' | 'foreign';
  action: 'ensure' | 'remove';
}
export interface GitExcludeIntentDelta {
  key: string;
  before: 'absent' | 'owned';
  after: 'absent' | 'owned';
}
export interface GitExcludeIntentV1 {
  git: GitCheckoutInfo;
  changes: GitExcludeIntentChange[];
  applied: GitExcludeIntentDelta[];
}

const activePaths = (intent: GitExcludeIntentV1) =>
  intent.changes.filter((change) => change.action === 'ensure').map(({ rule }) => rule.pattern);

export async function planExclusions(
  root: string,
  manifest: Manifest,
  hooks?: ProjectHooks,
): Promise<GitExcludeIntentV1> {
  const git = await inspectGitCheckout(root);
  const changes = await buildGitExcludeChanges(root, projectRules(manifest, hooks));
  const intent = { git, changes, applied: [] };
  assertPathsNotTracked(root, activePaths(intent));
  return intent;
}

// Reconstruct the allowlist from the adapters. A journal cannot authorize arbitrary Git patterns.
async function validate(root: string, intent: GitExcludeIntentV1) {
  if (!isDeepStrictEqual(intent.git, await inspectGitCheckout(root))) throw Error('Git checkout changed');
  const hooks = Object.fromEntries(commandTargets.map((target) => [target, []]));
  const known = new Map(
    projectRules({ version: 1, targets: {}, moduleBindings: {} }, hooks).map(({ key, pattern }) => [
      key,
      pattern,
    ]),
  );
  const directions = new Map<string, GitExcludeIntentChange>();
  for (const change of intent.changes) {
    const { rule, expected, action } = change;
    if (
      rule.owner !== 'workspace' ||
      !known.has(rule.key) ||
      known.get(rule.key) !== rule.pattern ||
      directions.has(rule.key) ||
      !['absent', 'owned', 'foreign'].includes(expected) ||
      !(action === 'ensure' || (action === 'remove' && expected === 'owned'))
    )
      throw Error('Invalid exclude change');
    directions.set(rule.key, change);
  }
  for (const { key, before, after } of intent.applied) {
    const change = directions.get(key);
    if (
      !change ||
      before !== change.expected ||
      before === after ||
      after !== (change.action === 'ensure' ? 'owned' : 'absent')
    )
      throw Error('Invalid exclude delta');
    directions.delete(key);
  }
}

export async function stageExclusions(root: string, intent: GitExcludeIntentV1, save: () => void) {
  await validate(root, intent);
  assertPathsNotTracked(root, activePaths(intent));
  applyGitExcludeChanges(root, intent.changes, (deltas) => {
    intent.applied = deltas;
    save();
  });
}

export async function verifyExclusions(root: string, intent: GitExcludeIntentV1) {
  await validate(root, intent);
  await verifyGitExcludePostState(root, intent);
  const paths = activePaths(intent);
  assertPathsNotTracked(root, paths);
  assertPathsIgnored(root, paths);
}

export async function rollbackExclusions(root: string, intent: GitExcludeIntentV1) {
  if (!intent.applied.length) return;
  await validate(root, intent);
  const pending = await reconcileAppliedGitExcludeDeltas(root, intent);
  if (pending.length) applyGitExcludeChanges(root, inverseGitExcludeChanges(intent, pending));
  await verifyGitExcludeRevertedState(root, intent, intent.applied);
}
