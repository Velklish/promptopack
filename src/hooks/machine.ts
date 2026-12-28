import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { sha256 } from '../layout/fs.js';
import { layoutAdapterRegistry } from '../layout/registry.js';
import type { AgentFlavor } from '../layout/user-scope-mcp.js';
import type { WorkspaceParticipant } from './hook-operation.js';
import {
  applyPreparedWorkspaceHooks,
  prepareWorkspaceHooks,
  recoverWorkspaceHooks,
  type WorkspaceHook,
  type WorkspaceHookBatch,
} from './workspace.js';

const targets = { 'claude-code': 'claude', codex: 'codex', cursor: 'cursor' } as const;
export type MachineHook = Omit<WorkspaceHook, 'group'> & { agent: AgentFlavor };
export interface MachineModule {
  name: string;
  machineHooks: readonly MachineHook[];
}
export interface MachineHooksTrustPolicy {
  withLock<T>(home: string, work: () => Promise<T>): Promise<T>;
  authorize(home: string, module: Readonly<MachineModule>): boolean;
}
export interface MachinePreferences {
  release?: readonly string[];
  restore?: readonly string[];
}
export interface MachineInput {
  home: string;
  modules: readonly MachineModule[];
  preferences?: Partial<Record<AgentFlavor, MachinePreferences>>;
}
const segment = /^[a-z0-9][a-z0-9._-]*$/i;
const guard = (input: MachineInput, check: () => void): WorkspaceParticipant => ({
  id: `machine-policy-v1:${sha256(JSON.stringify([input.modules, input.preferences ?? {}]))}`,
  async stage() {
    check();
  },
  async beforeCommit() {
    check();
  },
  async finish() {},
});
function batchFor(input: MachineInput): WorkspaceHookBatch {
  const { home, modules, preferences = {} } = input;
  if (
    !Array.isArray(input.modules) ||
    Object.keys(input).some((key) => !['home', 'modules', 'preferences'].includes(key))
  )
    throw Error('Invalid machine input or reserved field');
  const names = new Set<string>();
  for (const module of modules) {
    if (
      typeof module.name !== 'string' ||
      !segment.test(module.name) ||
      !Array.isArray(module.machineHooks) ||
      names.has(module.name) ||
      Object.keys(module).some((key) => key !== 'name' && key !== 'machineHooks')
    )
      throw Error('Invalid machine module or reserved field');
    names.add(module.name);
    for (const hook of module.machineHooks) {
      if (
        typeof hook.agent !== 'string' ||
        !Object.hasOwn(targets, hook.agent) ||
        typeof hook.owner !== 'string' ||
        !segment.test(hook.owner)
      )
        throw Error('Invalid machine hook');
    }
  }
  if (Object.keys(preferences).some((key) => !Object.hasOwn(targets, key))) throw Error('Invalid preferences');
  const selections = (Object.keys(targets) as AgentFlavor[]).map((agent) => {
    const hooks = modules.flatMap((module) =>
      module.machineHooks
        .filter((h) => h.agent === agent)
        .map(({ agent: _, ...hook }) => ({ ...hook, owner: `${module.name}:${hook.owner}` })),
    );
    const preference = preferences[agent] ?? {};
    if (Object.keys(preference).some((key) => key !== 'release' && key !== 'restore'))
      throw Error('Invalid machine hook preference');
    const { release, restore } = preference;
    for (const owner of [...(release ?? []), ...(restore ?? [])])
      if (!hooks.some((h) => h.owner === owner)) throw Error('Unknown machine hook preference');
    return { target: targets[agent], enabled: true, hooks, release, restore };
  });
  return { root: home, accountHome: home, stateLocation: 'agents', selections };
}
function checkDestinations(home: string) {
  const directories = [
    '',
    '.agents',
    '.agents/promptopack',
    '.agents/promptopack/hooks',
    '.promptopack',
    '.promptopack/account-hooks',
  ];
  const files = Object.values(targets).map((target) => layoutAdapterRegistry.get(target)!.hooks!.path);
  for (const rel of [...directories, ...files.map((file) => path.dirname(file)), ...files]) {
    const stat = lstatSync(path.join(home, rel), { throwIfNoEntry: false });
    if (!stat) continue;
    if (
      (files.includes(rel) ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) ||
      (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0))
    )
      throw Error(`Unsafe machine hook destination: ${rel}`);
  }
}

async function authorized<T>(
  input: MachineInput,
  policy: MachineHooksTrustPolicy,
  run: (batch: WorkspaceHookBatch, peer: WorkspaceParticipant) => Promise<T>,
) {
  const copy = structuredClone(input);
  if (!path.isAbsolute(copy.home)) throw Error('Expected absolute home');
  const home = realpathSync(copy.home);
  if (path.resolve(copy.home) !== home) throw Error('Expected physical machine home');
  copy.home = home;
  return policy.withLock(home, async () => {
    const batch = batchFor(copy);
    const check = () => {
      checkDestinations(home);
      for (const module of copy.modules)
        if (policy.authorize(home, structuredClone(module)) !== true) throw Error('Untrusted machine hooks');
    };
    check();
    return run(batch, guard(copy, check));
  });
}
/** The host supplies the complete trusted module set and serializes changes to this account. */
export function machineHooks(input: MachineInput, policy: MachineHooksTrustPolicy) {
  return authorized(input, policy, (batch, peer) =>
    applyPreparedWorkspaceHooks(prepareWorkspaceHooks(batch), peer),
  );
}
export function recoverMachineHooks(input: MachineInput, policy: MachineHooksTrustPolicy) {
  return authorized(input, policy, ({ root }, peer) =>
    recoverWorkspaceHooks(
      { root, accountHome: root, stateLocation: 'agents', targets: Object.values(targets) },
      peer,
    ),
  );
}
