import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { LayoutTarget } from '../layout/adapter.js';
import { object as isRecord } from '../layout/mcp.js';
import { readLayoutState, type LayoutState } from '../layout/plan.js';
import { layoutAdapterRegistry } from '../layout/registry.js';
import { readSharedMcpState, type SharedMcpState } from '../layout/shared-mcp.js';

export interface TransactionParticipant {
  prepare(id: string): void | Promise<void>;
  commit(id: string): void | Promise<void>;
  rollback(id: string): void | Promise<void>;
}
export const MANIFEST_REL = '.agents/manifest.json';
export type Manifest = {
  version: 1;
  targets: Partial<Record<LayoutTarget, LayoutState>>;
  shared?: SharedMcpState;
  moduleBindings?: Readonly<Record<string, string>>;
};
export function manifestState(value: unknown): Manifest {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.targets))
    throw Error('Invalid layout manifest');
  const targets: Manifest['targets'] = {};
  for (const [id, raw] of Object.entries(value.targets)) {
    const target = layoutAdapterRegistry.get(id)?.target;
    const state = readLayoutState(raw);
    if (!target || target !== state.target) throw Error('Invalid manifest target');
    targets[target] = state;
  }
  const { moduleBindings } = value;
  if (
    moduleBindings !== undefined &&
    (!isRecord(moduleBindings) ||
      Object.entries(moduleBindings).some(
        ([name, dir]) =>
          !/^[a-z0-9][a-z0-9._-]*$/i.test(name) || typeof dir !== 'string' || !path.isAbsolute(dir),
      ))
  )
    throw Error('Invalid module bindings');
  return {
    version: 1,
    targets,
    ...(moduleBindings !== undefined && { moduleBindings: moduleBindings as Record<string, string> }),
    ...(value.shared !== undefined && { shared: readSharedMcpState(value.shared) }),
  };
}
export function captureManifest(root: string) {
  const file = path.join(realpathSync(root), MANIFEST_REL);
  const read = () => {
    const dir = lstatSync(path.dirname(file), { throwIfNoEntry: false });
    if (dir && !dir.isDirectory()) throw Error('Unsafe manifest directory');
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Unsafe manifest');
    return readFileSync(file, 'utf8');
  };
  const text = read();
  const manifest = manifestState(text === null ? { version: 1, targets: {} } : JSON.parse(text));
  return {
    file,
    text,
    manifest,
    assertCurrent() {
      if (read() !== text) throw Error('Stale manifest');
    },
  };
}
export const loadManifest = (root: string) => captureManifest(root).manifest;
