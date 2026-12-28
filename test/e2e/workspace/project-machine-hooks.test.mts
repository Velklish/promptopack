import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, readFileSync, realpathSync, readdirSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import {
  applyWorkspace,
  inspectRecovery,
  inspectWorkspaceHookOwnership,
  machineHooks,
  recoverMachineHooks,
  projectHookBatch,
  planWorkspaceHooks,
} from 'promptopack';
import { put, scratch } from '../../support/fixtures.mts';

const session = { owner: 'session', event: 'SessionStart', command: 'node start.js', timeout: 15 };
const moduleSpec = {
  name: 'notes',
  machineHooks: [
    { ...session, agent: 'claude-code' },
    {
      ...session,
      agent: 'codex',
      owner: 'write',
      event: 'PostToolUse',
      matcher: 'apply_patch|search_facts|save_fact|flag_fact|confirm_facts|list_services',
      timeout: 10,
    },
    ...['sessionStart', 'afterFileEdit', 'afterMCPExecution'].map((event, i) => ({
      agent: 'cursor' as const,
      event,
      owner: event,
      command: `node ${event}.js`,
      timeout: i ? 10 : 15,
    })),
    {
      ...session,
      agent: 'claude-code',
      event: 'Stop',
      owner: 'stop',
      command: 'node stop.js',
    },
    { ...session, agent: 'codex', event: 'Stop', owner: 'stop', command: 'node stop.js' },
  ] as const,
};
const policy: Parameters<typeof machineHooks>[1] = {
  withLock: (_home: string, run) => run(),
  authorize: () => true,
};
test('machine ownership is namespaced, account scoped and release is per agent', async (t) => {
  const home = realpathSync(scratch(t)),
    spec = { home, modules: [moduleSpec] };
  const json = (rel: string) => JSON.parse(readFileSync(path.join(home, rel), 'utf8'));
  put(home, '.claude/settings.json', '{"theme":"dark"}');
  await machineHooks(spec, policy);
  assert.equal(json('.claude/settings.json').theme, 'dark');
  assert.equal(json('.codex/hooks.json').hooks.PostToolUse[0].matcher, moduleSpec.machineHooks[1].matcher);
  const cursor = json('.cursor/hooks.json').hooks;
  assert.deepEqual(
    [cursor.sessionStart, cursor.afterFileEdit, cursor.afterMCPExecution].map((group) => group[0].timeout),
    [15, 10, 10],
  );
  assert.equal((await machineHooks(spec, policy)).changed, false);
  const inspect = (target: 'claude' | 'codex') =>
    inspectWorkspaceHookOwnership({ root: home, target, stateLocation: 'agents' });
  await machineHooks({ ...spec, preferences: { codex: { release: ['notes:stop'] } } }, policy);
  assert.deepEqual(inspect('codex')!.released, ['notes:stop']);
  assert.deepEqual(inspect('claude')!.released, []);
  await machineHooks(spec, policy);
  assert.deepEqual(inspect('codex')!.released, ['notes:stop']);
  await machineHooks({ ...spec, preferences: { codex: { restore: ['notes:stop'] } } }, policy);
  assert.ok(inspect('codex')!.owners.includes('notes:stop'));
  await machineHooks({ home, modules: [] }, policy);
  assert.deepEqual(json('.claude/settings.json'), { theme: 'dark' });
});
test('machine recovery requires authorization and the same complete module definitions', async (t) => {
  const home = realpathSync(scratch(t));
  const input = { home, modules: [moduleSpec] };
  const crash = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {machineHooks} from 'promptopack';
    let checks=0;
    await machineHooks(JSON.parse(process.argv[1]),{withLock:(_home,run)=>run(),authorize(){ if(++checks===3)process.exit(47);return true; }});
  `,
      JSON.stringify(input),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(crash.status, 47, crash.stderr);
  assert.ok(existsSync(path.join(home, '.codex/hooks.json')));
  await assert.rejects(recoverMachineHooks(input, { ...policy, authorize: () => false }), /Untrusted/);
  await assert.rejects(recoverMachineHooks({ home, modules: [] }, policy), /original transaction participant/);
  await recoverMachineHooks(input, policy);
  assert.equal(existsSync(path.join(home, '.codex/hooks.json')), false);
});
test('machine hooks reject writable directories, aliased homes and hard-linked files', async (t) => {
  const home = realpathSync(scratch(t));
  const run = (home: string) => machineHooks({ home, modules: [moduleSpec] }, policy);
  const alias = path.join(scratch(t), 'alias');
  symlinkSync(home, alias, 'dir');
  await assert.rejects(run(alias), /physical/);
  const file = put(home, '.cursor/hooks.json', '{}');
  chmodSync(path.dirname(file), 0o777);
  await assert.rejects(run(home), /Unsafe/);
  chmodSync(path.dirname(file), 0o700);
  linkSync(file, path.join(home, 'other'));
  await assert.rejects(run(home), /Unsafe/);
  assert.equal(readFileSync(file, 'utf8'), '{}');
});
test('policy denies before writes, rejects namespace fields and rechecks during commit', async (t) => {
  const home = realpathSync(scratch(t)),
    spec = { home, modules: [moduleSpec] };
  await assert.rejects(machineHooks(spec, { ...policy, authorize: () => false }), /Untrusted/);
  for (const field of ['installer', 'ownerNamespace', 'legacyStableHomeKey'])
    await assert.rejects(
      machineHooks({ home, modules: [{ ...moduleSpec, [field]: 'inject' }] }, policy),
      /reserved/,
    );
  assert.deepEqual(readdirSync(home), []);
  let checks = 0;
  await assert.rejects(machineHooks(spec, { ...policy, authorize: () => ++checks < 3 }), /Untrusted/);
  assert.equal(existsSync(path.join(home, '.codex/hooks.json')), false);
});
test('host commit failure rolls back project hooks, layout and manifest together', async (t) => {
  const root = realpathSync(scratch(t));
  const hooks = { claude: [session], codex: [session] };
  const spec = {
    root,
    targets: ['codex'] as const,
    skills: [],
    rules: [],
    subagents: [],
    servers: [{ name: 'read', definition: { command: 'probe' } }],
    hooks,
  };
  const calls: string[][] = [];
  const host = {
    prepare(id: string) {
      calls.push(['prepare', id]);
    },
    commit(id: string) {
      calls.push(['commit', id]);
      throw Error('host failure');
    },
    rollback(id: string) {
      calls.push(['rollback', id]);
    },
  };
  assert.equal(planWorkspaceHooks(projectHookBatch(root, hooks)).changed, true);
  await assert.rejects(applyWorkspace(spec, host), /host failure/);
  assert.deepEqual(
    calls.map((c) => c[0]),
    ['prepare', 'commit', 'rollback'],
  );
  assert.equal(new Set(calls.map((c) => c[1])).size, 1);
  for (const rel of [
    '.claude/settings.json',
    '.codex/hooks.json',
    '.codex/config.toml',
    '.agents/manifest.json',
  ])
    assert.equal(existsSync(path.join(root, rel)), false);
  assert.deepEqual(inspectRecovery(root), { hooks: { pending: false }, layouts: [] });
  await applyWorkspace(spec);
  assert.equal(planWorkspaceHooks(projectHookBatch(root, hooks)).changed, false);
});
