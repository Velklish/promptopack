import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const pendingRefusal = 'Pending operation unexpectedly returned successfully';
const detects = (result: import('node:child_process').SpawnSyncReturns<string>, expected: string) =>
  result.status === 1 && result.stderr.includes(expected);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'planner-mutations-'));
try {
  fs.cpSync('dist', path.join(root, 'dist'), { recursive: true });
  for (const dir of ['unit/hooks', 'integration/hooks', 'support'])
    fs.mkdirSync(path.join(root, 'test', dir), { recursive: true });
  fs.copyFileSync('test/unit/hooks/planner.test.mts', path.join(root, 'test/unit/hooks/planner.test.mts'));
  fs.copyFileSync('package.json', path.join(root, 'package.json'));
  const file = path.join(root, 'dist/hooks/hook-plan.js');
  const baseline = fs.readFileSync(file, 'utf8');
  const run = () =>
    spawnSync(
      process.execPath,
      [
        '--test',
        '--test-reporter=spec',
        '--test-reporter-destination=stderr',
        'test/unit/hooks/planner.test.mts',
      ],
      { cwd: root, encoding: 'utf8' },
    );
  assert.equal(run().status, 0);
  for (const [from, to, expected] of [
    ['matches.length !== 1', 'matches.length < 1', 'duplicate physical callback is ambiguous'],
    [
      's.list.splice(s.location.callbackIndex, 1)',
      's.list.splice(s.location.callbackIndex, 2)',
      'flat removal preserves user fields and siblings',
    ],
  ]) {
    assert.equal(baseline.split(from).length, 2);
    fs.writeFileSync(file, baseline.replace(from, to));
    const result = run();
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(expected), result.stderr);
    console.log('Killed:', expected);
  }
  fs.writeFileSync(file, baseline);
  assert.equal(run().status, 0);
  fs.copyFileSync('test/support/fixtures.mts', path.join(root, 'test/support/fixtures.mts'));
  for (const dependency of ['yaml', 'smol-toml']) {
    const directory = path.join('node_modules', dependency);
    fs.cpSync(directory, path.join(root, directory), { recursive: true });
  }
  const antigravity = 'test/integration/antigravity/hooks.test.mts';
  fs.mkdirSync(path.dirname(path.join(root, antigravity)), { recursive: true });
  fs.copyFileSync(antigravity, path.join(root, antigravity));
  const operation = 'test/integration/hooks/hook-operation.test.mts';
  fs.copyFileSync(operation, path.join(root, operation));
  fs.copyFileSync(
    'test/support/observe-publication.mts',
    path.join(root, 'test/support/observe-publication.mts'),
  );
  for (const [module, suite, from, to, reason, expected] of [
    [
      'dist/hooks/hook-plan.js',
      antigravity,
      'native.namedGroups || equal(e.shell, scope.shell)',
      'equal(e.shell, scope.shell)',
      'limit Antigravity collisions to one group',
      'detect a manual command in every group',
    ],
    [
      'dist/hooks/hook-delivery.js',
      antigravity,
      'proof.created && !Object.keys(events).length',
      '!Object.keys(events).length',
      'remove a pre-existing Antigravity group',
      'keep pre-existing containers',
    ],
    [
      'dist/hooks/hook-delivery.js',
      antigravity,
      'proof.events.includes(event) && Array.isArray(list) && !list.length',
      'proof.events.includes(event) && Array.isArray(list)',
      'drop manual Antigravity callbacks on retirement',
      'prune only empty owned containers after foreign edits',
    ],
    [
      'dist/hooks/hook-operation.js',
      operation,
      '    assertHookOperationIdle(scope);',
      '    /* omitted */',
      're-entry into pending transaction',
      pendingRefusal,
    ],
  ]) {
    const target = path.join(root, module),
      original = fs.readFileSync(target, 'utf8');
    const args =
      suite === antigravity
        ? [
            '--test',
            '--test-reporter=spec',
            '--test-reporter-destination=stderr',
            '--test-name-pattern=manual commands|retirement preserves|unrelated edits',
            suite,
          ]
        : ['--test', '--test-reporter=spec', '--test-reporter-destination=stderr', suite];
    const invoke = () => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
    assert.equal(original.split(from).length, 2);
    assert.equal(invoke().status, 0);
    if (expected === pendingRefusal) {
      const unrelated = 'unrelated fixture failure inside commitHookOperation';
      fs.writeFileSync(
        target,
        original.replace(
          from,
          `    if (snapshot(path.join(scope.directory,'pending.json')) !== null) process.getBuiltinModule('node:assert/strict').fail(${JSON.stringify(unrelated)});\n${from}`,
        ),
      );
      const control = invoke();
      assert.equal(control.status, 1, control.stderr);
      assert.ok(control.stderr.includes(`AssertionError [ERR_ASSERTION]: ${unrelated}`), control.stderr);
      assert.equal(detects(control, pendingRefusal), false, control.stderr);
    }
    fs.writeFileSync(target, original.replace(from, to));
    const result = invoke();
    assert.ok(detects(result, expected), `${reason}: ${result.stderr}`);
    fs.writeFileSync(target, original);
    assert.equal(invoke().status, 0);
    console.log('Killed:', reason);
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
