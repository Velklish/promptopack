import { scratch } from '../../support/fixtures.mts';
import test from 'node:test';
import { observePublication } from '../../support/observe-publication.mts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertHookOperationIdle,
  commitHookOperation,
  findHookOperation,
  reconcileOrphanedHookOperation,
  recoverHookOperation,
} from '../../../dist/hooks/hook-operation.js';
import { qualifyStagingHelper } from '../../../dist/hooks/protected-rename.js';

function fixture(root: string) {
  const directory = path.join(root, 'journal');
  const targets = ['config', 'metadata'].map((n) => path.join(root, n));
  return { directory, targets, pointers: [path.join(root, 'pointer')] };
}
const changes = (scope: ReturnType<typeof fixture>) =>
  scope.targets.map((file: string) => ({ file, before: null, after: 'applied' }));
function requirePendingRefusal(scope: ReturnType<typeof fixture>) {
  try {
    commitHookOperation(scope, changes(scope));
  } catch (error) {
    if (error instanceof Error && error.message === 'Unfinished hook operation' && error.constructor === Error)
      return;
    throw error;
  }
  assert.fail('Pending operation unexpectedly returned successfully');
}
const [, , child, root, boundary] = process.argv;
if (child === '--child') {
  const scope = fixture(root);
  let count = 0;
  const rename = fs.renameSync;
  fs.renameSync = (...args) => {
    rename(...args);
    if (++count === Number(boundary)) process.exit(73);
  };
  observePublication({
    after() {
      if (++count === Number(boundary)) process.exit(73);
    },
  });
  const unlink = fs.unlinkSync;
  fs.unlinkSync = (...args) => {
    unlink(...args);
    if (++count === Number(boundary)) process.exit(73);
  };
  syncBuiltinESMExports();
  commitHookOperation(scope, changes(scope));
} else if (child === '--native-child') {
  const scope = fixture(root),
    file = scope.targets[0];
  commitHookOperation(scope, changes(scope), [
    {
      files: [file],
      run: () => {
        fs.writeFileSync(file, 'partial native output');
        process.exit(74);
      },
      verify: () => false,
    },
  ]);
} else {
  test('recovery preserves partial native output until it is reconciled', (t) => {
    const nativeRoot = fs.realpathSync(scratch(t));
    const scope = fixture(nativeRoot);
    assert.equal(
      spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--native-child', nativeRoot]).status,
      74,
    );
    assert.throws(() => recoverHookOperation(scope), /unrecognized value/);
    assert.equal(fs.readFileSync(scope.targets[0], 'utf8'), 'partial native output');
    assert.equal(fs.existsSync(scope.targets[1]), false);
    fs.unlinkSync(scope.targets[0]);
    recoverHookOperation(scope);
  });
  // The helper checkpoints both staged files together. In-process staging records one at a time.
  const committedAt = qualifyStagingHelper().mode === 'helper' ? 7 : 8;
  const clearedAt = committedAt + 2;
  for (let boundary = 1; boundary <= clearedAt; boundary++) {
    test(`recovery after write ${boundary} respects the commit boundary`, (t) => {
      const root = fs.realpathSync(scratch(t));
      const scope = fixture(root);
      assert.equal(
        spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', root, String(boundary)], {
          stdio: 'inherit',
        }).status,
        73,
      );
      if (boundary < clearedAt) {
        requirePendingRefusal(scope);
        assert.throws(
          () => recoverHookOperation({ ...scope, targets: [...scope.targets].reverse() }),
          /scope mismatch/,
        );
        recoverHookOperation(scope);
      } else assert.equal(findHookOperation(scope.directory, scope.pointers), null);
      for (const file of scope.targets) assert.equal(fs.existsSync(file), boundary >= committedAt);
      assert.equal(fs.existsSync(scope.pointers[0]), false);
      assert.equal(fs.existsSync(path.join(scope.directory, 'pending.json')), false);
      assert.deepEqual(
        fs.readdirSync(root).filter((name) => name.startsWith('.layout-')),
        [],
      );
    });
  }
  test('verified external failure rolls back and unrelated values block re-entry', (t) => {
    const root = fs.realpathSync(scratch(t));
    const scope = fixture(root);
    const [config, receipt] = scope.targets;
    const external = {
      files: [config],
      run: () => {
        fs.writeFileSync(config, 'known normalization');
        return 7;
      },
      verify: () => false,
      verifyFailure: (_before: readonly (string | null)[], after: readonly (string | null)[]) =>
        after[0] === 'known normalization',
    };
    assert.throws(() => commitHookOperation(scope, changes(scope), [external]), /External hook step failed/);
    assert.equal(fs.existsSync(config), false);
    assert.equal(fs.existsSync(receipt), false);
    assert.equal(findHookOperation(scope.directory, scope.pointers), null);

    external.run = () => {
      fs.writeFileSync(config, 'unrelated user value');
      return 7;
    };
    assert.throws(() => commitHookOperation(scope, changes(scope), [external]), /unrecognized value/);
    assert.throws(
      () => assertHookOperationIdle({ ...scope, pointers: [path.join(root, 'other-project')] }),
      /Unfinished/,
    );
    assert.deepEqual(findHookOperation(scope.directory, scope.pointers), scope);
    assert.throws(() => recoverHookOperation(scope), /unrecognized value/);
    assert.equal(fs.readFileSync(config, 'utf8'), 'unrelated user value');
    assert.equal(fs.existsSync(receipt), false);
    fs.writeFileSync(config, 'applied');
    assert.throws(() => recoverHookOperation(scope), /unrecognized value/);
    assert.equal(fs.readFileSync(config, 'utf8'), 'applied');
    fs.unlinkSync(config);
    recoverHookOperation(scope);
    assert.equal(fs.existsSync(config), false);
  });
  test('recovery of a moved project requires matching pointers and preserves unrelated edits', (t) => {
    const root = fs.realpathSync(scratch(t));
    const scope = fixture(root);
    const oldProject = path.join(root, 'old-project');
    const newProject = path.join(root, 'moved-project');
    const moved = {
      ...scope,
      targets: [path.join(oldProject, 'config')],
      pointers: [...scope.pointers, path.join(oldProject, 'pending')],
    };
    assert.throws(
      () =>
        commitHookOperation(moved, changes(moved), [
          {
            verify: () => false,
            files: moved.targets,
            run: () => {
              fs.writeFileSync(moved.targets[0], 'third value');
              return 7;
            },
          },
        ]),
      /unrecognized value/,
    );
    fs.renameSync(oldProject, newProject);
    const movedPath = path.join(newProject, 'config');
    assert.throws(
      () => recoverHookOperation(moved, { from: oldProject, to: newProject }),
      /unrecognized value/,
    );
    assert.equal(fs.readFileSync(movedPath, 'utf8'), 'third value');
    fs.writeFileSync(movedPath, 'applied');
    assert.throws(
      () => recoverHookOperation(moved, { from: oldProject, to: newProject }),
      /unrecognized value/,
    );
    fs.unlinkSync(movedPath);
    recoverHookOperation(moved, { from: oldProject, to: newProject });
    assert.equal(fs.existsSync(movedPath), false);
    assert.equal(fs.existsSync(path.join(newProject, 'pending')), false);
  });
  test('lost journals require complete snapshots and confirmed reconciliation', (t) => {
    const root = fs.realpathSync(scratch(t));
    const scope = fixture(root);
    const [config, receipt] = scope.targets;
    const external = {
      files: [config],
      run: () => {
        fs.writeFileSync(config, 'unrelated user value');
        return 7;
      },
      verify: () => false,
      verifyFailure: (_before: readonly (string | null)[], after: readonly (string | null)[]) =>
        after[0] === 'known normalization',
    };
    assert.throws(() => commitHookOperation(scope, changes(scope), [external]), /unrecognized value/);
    fs.unlinkSync(path.join(scope.directory, 'pending.json'));
    assert.throws(() => recoverHookOperation(scope), /Missing operation journal/);
    const reconciliation = [
      { file: config, before: 'unrelated user value', after: 'unrelated user value' },
      { file: receipt, before: null, after: 'explicitly released' },
    ];
    assert.throws(
      () => reconcileOrphanedHookOperation(scope, reconciliation.slice(0, 1)),
      /Invalid protected operation/,
    );
    assert.throws(
      () =>
        reconcileOrphanedHookOperation(scope, [{ ...reconciliation[0], before: 'stale' }, reconciliation[1]]),
      /changed/,
    );
    assert.equal(fs.existsSync(scope.pointers[0]), true);
    reconcileOrphanedHookOperation(scope, reconciliation);
    assert.equal(fs.readFileSync(config, 'utf8'), 'unrelated user value');
    assert.equal(fs.readFileSync(receipt, 'utf8'), 'explicitly released');
    assert.equal(fs.existsSync(scope.pointers[0]), false);
  });
}
