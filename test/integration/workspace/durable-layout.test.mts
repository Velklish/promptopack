import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { applyWorkspace, inspectRecovery, prepareWorkspace, recoverWorkspace } from 'promptopack';
import { applyGitExcludeChanges } from '../../../dist/delivery/git-exclude.js';
import {
  assertPathsIgnored,
  assertPathsNotTracked,
  inspectGitCheckout,
} from '../../../dist/delivery/checkout.js';
import { buildGitExcludeChanges, inverseGitExcludeChanges } from '../../../dist/delivery/exclude-plan.js';
import {
  findPendingLayoutTransactions,
  layoutParticipant,
  recoverLayoutTransaction,
} from '../../../dist/delivery/durable-layout.js';
import { put, scratch } from '../../support/fixtures.mts';

const local = (root: string) => ({
  root,
  targets: ['cursor'] as const,
  skills: [],
  rules: [],
  subagents: [],
  servers: [{ name: 'read', definition: { command: 'probe' } }],
  gitExclude: true,
});

test('workspace owns only its local exclusions and refuses tracked destinations before publication', async (t) => {
  const root = realpathSync(scratch(t));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  const file = put(root, '.git/info/exclude', '/foreign\n');
  const spec = local(root);
  await applyWorkspace(spec);
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), '');
  assert.match(readFileSync(file, 'utf8'), /\/\.cursor\/mcp.json/);
  await applyWorkspace({ ...spec, targets: [] });
  assert.doesNotMatch(readFileSync(file, 'utf8'), /\/\.cursor\/mcp.json/);
  assert.ok(readFileSync(file, 'utf8').startsWith('/foreign\n'));
  put(root, '.cursor/mcp.json', '{}');
  git('add', '.cursor/mcp.json');
  await assert.rejects(prepareWorkspace(spec), /cannot be tracked/);
});

for (const hooks of [undefined, { claude: [{ owner: 'init', event: 'SessionStart', command: 'probe' }] }]) {
  test(`process exit in host commit recovers files, manifest and Git rules ${hooks ? 'with' : 'without'} hooks`, async (t) => {
    const root = realpathSync(scratch(t));
    execFileSync('git', ['init', '-q'], { cwd: root });
    const file = put(root, '.git/info/exclude', '/foreign\n');
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import {applyWorkspace} from 'promptopack';
      await applyWorkspace(JSON.parse(process.argv[1]),{prepare(){},commit(){ process.exit(23) },rollback(){}});
    `,
        JSON.stringify({ ...local(root), hooks }),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 23, result.stderr);
    const { layouts } = inspectRecovery(root);
    assert.equal(layouts.length, 1);
    assert.equal(layouts[0].ready, true);
    assert.ok(existsSync(path.join(root, '.agents/manifest.json')));
    await assert.rejects(recoverWorkspace(root), /participant/i);
    const called: string[] = [];
    assert.equal(
      await recoverWorkspace(root, {
        prepare: assert.fail,
        commit: assert.fail,
        rollback: (id) => {
          called.push(id);
        },
      }),
      true,
    );
    assert.deepEqual(called, [layouts[0].operationId]);
    assert.equal(await recoverWorkspace(root), false);
    assert.equal(readFileSync(file, 'utf8'), '/foreign\n');
    for (const rel of ['.agents/manifest.json', '.cursor/mcp.json', '.claude/settings.json'])
      assert.equal(existsSync(path.join(root, rel)), false);
  });
}

test('recover interrupted publication; never overwrite a later edit', async (t) => {
  const root = realpathSync(scratch(t)),
    id = randomUUID();
  const file = put(root, '.agents/rules/demo.md', 'before');
  const peer = layoutParticipant(root, (io) => io.write(file, 'after'));
  await peer.stage(id);
  assert.deepEqual(findPendingLayoutTransactions(root), [{ operationId: id, ready: false }]);
  put(root, '.agents/rules/demo.md', 'external edit');
  await assert.rejects(recoverLayoutTransaction(root, id, 'rollback'), /unexpected path/);
  assert.equal(readFileSync(file, 'utf8'), 'external edit');
  put(root, '.agents/rules/demo.md', 'after');
  await recoverLayoutTransaction(root, id, 'rollback');
  assert.equal(readFileSync(file, 'utf8'), 'before');
  assert.deepEqual(findPendingLayoutTransactions(root), []);
});
test('layout operations refuse hook files, escaping paths and symbolic parents', async (t) => {
  const root = realpathSync(scratch(t));
  symlinkSync(scratch(t), path.join(root, '.cursor'), 'dir');
  for (const name of ['.agents/hooks.json', '.codex/hooks.json', '../escape', '.cursor/data', '.git/config']) {
    const id = randomUUID(),
      file = path.join(root, name);
    const peer = layoutParticipant(root, (io) => io.write(file, 'unsafe'));
    await assert.rejects(peer.stage(id));
    await peer.finish(id, 'rollback');
    assert.equal(existsSync(file), false);
  }
});
test('local exclude pairs preserve foreign lines, reject stale ownership and undo only their delta', async (t) => {
  const root = realpathSync(scratch(t));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  const file = put(root, '.git/info/exclude', '/foreign\n');
  assert.equal((await inspectGitCheckout(root)).excludeFile, file);
  const changes = await buildGitExcludeChanges(root, [
    { key: 'one', pattern: '/foreign', action: 'remove' },
    { key: 'two', pattern: '/.agents/manifest.json', action: 'ensure' },
  ]);
  assert.equal(changes.length, 1);
  const applied = applyGitExcludeChanges(root, changes);
  assert.throws(() => applyGitExcludeChanges(root, changes), /Stale/);
  put(root, '.agents/manifest.json', '{}');
  assertPathsIgnored(root, ['.agents/manifest.json']);
  applyGitExcludeChanges(
    root,
    inverseGitExcludeChanges({ git: await inspectGitCheckout(root), changes, applied }),
  );
  assert.equal(readFileSync(file, 'utf8'), '/foreign\n');
  assert.throws(() => assertPathsIgnored(root, ['.agents/manifest.json']));
  git('add', '.agents/manifest.json');
  assert.throws(() => assertPathsNotTracked(root, ['.agents/manifest.json']));
  unlinkSync(file);
  symlinkSync(path.join(root, '.agents/manifest.json'), file);
  await assert.rejects(inspectGitCheckout(root), /unsafe-exclude|Unsafe Git exclude/);
});
