import { mkdirSync, realpathSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import { statOf } from '../delivery/layout-journal.js';
import { writeAtomic } from '../layout/fs.js';
import { isVersion, readModule, type ModuleHostPolicy } from './manifest.js';
import { readText } from './store.js';
import { choices, workspaceFile, workspaceModules } from './workspace-modules.js';

export interface BaseSelection {
  readonly dir: string;
  readonly repo: string;
  readonly ref: string;
  readonly version: string;
}

export function readBaseSelection(root: string, policy: ModuleHostPolicy = {}): BaseSelection {
  const { base } = workspaceModules(root, policy);
  if (!base) throw Error('Missing workspace base');
  const dir = path.join(root, '.agents/base');
  const physical = realpathSync(dir);
  const legacy = statOf(path.join(physical, 'base.json'));
  const meta = legacy ? JSON.parse(readText(physical, 'base.json')) : readModule(physical, policy);
  if (!isVersion(meta.version) || (!legacy && (meta.role !== 'base' || meta.name !== base.name)))
    throw Error('Invalid installed base');
  return { dir, repo: base.repo, ref: base.tag, version: meta.version };
}

export function readModuleSelection(root: string, policy: ModuleHostPolicy = {}) {
  const { state, revision, modules, base } = workspaceModules(root, policy);
  const overrides = choices(state.overrides);
  const recommendations = choices(state.recommendations);
  if (base && overrides[base.name] === false) throw Error('Cannot disable the workspace base');
  return {
    revision,
    modules: modules.map((item) => ({
      ...item,
      enabled: overrides[item.name] ?? recommendations[item.name] ?? item.default ?? true,
      overridden: Object.hasOwn(overrides, item.name),
    })),
  };
}

/** Replace personal choices only if both composition inputs still match the read revision. */
export function writeModuleSelection(
  root: string,
  revision: string,
  overrides: Readonly<Record<string, boolean>>,
  policy: ModuleHostPolicy = {},
) {
  root = realpathSync(root);
  const current = () => {
    const input = workspaceModules(root, policy);
    if (input.revision !== revision) throw Error('Stale module selection');
    return input;
  };
  const { state, modules } = current();
  const next = choices(overrides);
  for (const key of Object.keys(next))
    if (!modules.some((m) => m.name === key)) throw Error(`Unknown or mandatory module: ${key}`);
  const lock = path.join(root, '.agents/selection.lock');
  mkdirSync(lock);
  try {
    writeAtomic(path.join(root, workspaceFile), JSON.stringify({ ...state, overrides: next }, null, 2) + '\n', {
      mode: 0o600,
      beforeRename: current,
    });
  } finally {
    rmdirSync(lock);
  }
}
