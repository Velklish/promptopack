import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  applyPreparedWorkspaceHooks,
  inspectWorkspaceHookOperation,
  prepareWorkspaceHooks,
  recoverWorkspaceHooks,
  snapshot,
} from 'promptopack';
import { put, scratch } from '../../support/fixtures.mts';

const peer = { id: 'host', async stage() {}, async finish() {} };

function fixture(t: TestContext) {
  const base = fs.realpathSync(scratch(t));
  const root = path.join(base, 'project');
  const accountHome = path.join(base, 'account');
  fs.mkdirSync(root);
  const file = put(accountHome, 'tool/config', 'original');
  const batch = {
    root,
    accountHome,
    selections: [
      { target: 'codex' as const, enabled: true, hooks: [] as import('promptopack').WorkspaceHook[] },
    ],
  };
  return { batch, file, root, accountHome };
}

test('a host change alone marks the prepared hook batch as changed', async (t) => {
  const { batch, file } = fixture(t);
  assert.equal(prepareWorkspaceHooks(batch).changed, false);
  const plan = prepareWorkspaceHooks(batch, () => ({
    changes: [{ file, before: 'original', after: 'updated' }],
    steps: [],
    checkSource() {},
  }));
  assert.equal(plan.changed, true);
  await applyPreparedWorkspaceHooks(plan, peer);
  assert.equal(fs.readFileSync(file, 'utf8'), 'updated');
});

for (const outcome of ['commit', 'source refusal', 'participant refusal']) {
  function prepareHostStep(t: TestContext) {
    const { batch, file, root } = fixture(t);
    batch.selections[0].hooks.push({ owner: 'demo', event: 'SessionStart', command: 'start' });
    const document = path.join(root, '.codex/hooks.json');
    const receipt = path.join(root, '.promptopack/hooks/host.json');
    const events: string[] = [];
    const plan = prepareWorkspaceHooks(batch, (input) => {
      assert.equal(input.root, root);
      assert.equal(input.local, path.dirname(receipt));
      assert.equal(input.changes[0].file, document);
      const before = snapshot(file);
      return {
        changes: [
          { file, before, after: before },
          { file: receipt, before: null, after: 'recorded' },
        ],
        steps: [
          {
            files: [file, document],
            retain: [file],
            run() {
              events.push('run');
              fs.writeFileSync(file, 'installed');
              return 0;
            },
            verify(previous, next, exit) {
              assert.deepEqual(previous, ['original', null]);
              assert.deepEqual(next, ['installed', null]);
              return exit === 0;
            },
          },
        ],
        checkSource() {
          events.push('check');
          if (outcome === 'source refusal' && snapshot(receipt)) throw Error(outcome);
        },
      };
    });
    return { batch, file, document, receipt, events, plan };
  }

  test(`hook, host file and verified external step share one decision: ${outcome}`, async (t) => {
    const { batch, file, document, receipt, events, plan } = prepareHostStep(t);
    const apply = applyPreparedWorkspaceHooks(plan, {
      id: peer.id,
      async stage() {
        events.push('stage');
      },
      async beforeCommit() {
        assert.match(snapshot(document)!, /start/);
        assert.equal(snapshot(receipt), 'recorded');
        assert.equal(snapshot(file), 'installed');
        if (outcome === 'participant refusal') throw Error(outcome);
      },
      async finish(_id, decision) {
        events.push(decision);
      },
    });
    if (outcome === 'commit') {
      await apply;
      assert.deepEqual(events, ['stage', 'check', 'run', 'check', 'commit']);
      assert.equal(snapshot(file), 'installed');
      assert.equal(snapshot(receipt), 'recorded');
      assert.match(snapshot(document)!, /start/);
    } else {
      await assert.rejects(apply, { message: outcome });
      assert.equal(events.at(-1), 'rollback');
      assert.equal(snapshot(file), 'original');
      assert.equal(snapshot(receipt), null);
      assert.equal(snapshot(document), null);
    }
    assert.deepEqual(inspectWorkspaceHookOperation(batch), { pending: false });
  });
}

test('only declared files may be used by a step or replayed after interruption', async (t) => {
  const { batch, file, root, accountHome } = fixture(t);
  const step = {
    files: [file],
    retain: [file],
    run() {
      fs.writeFileSync(file, 'installed');
      return 0;
    },
    verify: (_before: readonly (string | null)[], after: readonly (string | null)[]) =>
      after[0] === 'installed',
  };
  const host = { changes: [] as import('promptopack').TargetChange[], steps: [step], checkSource() {} };
  const prepare = () => prepareWorkspaceHooks(batch, () => host);
  await assert.rejects(applyPreparedWorkspaceHooks(prepare(), peer), /step scope/);
  assert.equal(snapshot(file), 'original');
  host.changes.push({ file, before: 'original', after: 'original' });
  step.retain = [path.join(root, 'undeclared')];
  await assert.rejects(applyPreparedWorkspaceHooks(prepare(), peer), /step scope/);
  step.retain = [file];
  const plan = prepare();
  assert.equal(plan.changed, true);
  await assert.rejects(
    applyPreparedWorkspaceHooks(plan, {
      ...peer,
      async finish() {
        throw Error('interrupted');
      },
    }),
    /interrupted/,
  );
  const recovery = { root, accountHome, targets: ['codex'] as const };
  await assert.rejects(recoverWorkspaceHooks(recovery, peer), /scope mismatch/);
  await recoverWorkspaceHooks({ ...recovery, hostPaths: [file] }, peer);
  assert.equal(snapshot(file), 'installed');
  assert.deepEqual(inspectWorkspaceHookOperation(batch), { pending: false });
});

test('a host target must stay inside the selected physical workspace or account', (t) => {
  const { batch, root, accountHome, file } = fixture(t);
  const refuse = (file: string, input: Parameters<typeof prepareWorkspaceHooks>[0] = batch) =>
    assert.throws(
      () =>
        prepareWorkspaceHooks(input, () => ({
          changes: [{ file, before: null, after: 'updated' }],
          steps: [],
          checkSource() {},
        })),
      /Unsafe host hook path/,
    );
  refuse(path.join(root + '-other', 'config'));
  refuse(root + path.sep + '../outside');
  refuse(file, { root, selections: batch.selections });
  const link = path.join(root, 'link');
  fs.symlinkSync(accountHome, link, process.platform === 'win32' ? 'junction' : 'dir');
  refuse(path.join(link, 'new'));
  if (process.platform !== 'win32') {
    fs.chmodSync(file, 0o666);
    refuse(file);
    fs.chmodSync(file, 0o600);
    fs.chmodSync(path.dirname(file), 0o777);
    refuse(file);
    fs.chmodSync(path.dirname(file), 0o700);
  }
  fs.linkSync(file, path.join(root, 'alias'));
  refuse(file);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
});

test('a replacement with identical bytes invalidates the prepared host change', async (t) => {
  const { batch, file } = fixture(t);
  const plan = prepareWorkspaceHooks(batch, () => ({
    changes: [{ file, before: snapshot(file), after: 'updated' }],
    steps: [],
    checkSource() {},
  }));
  fs.renameSync(file, file + '.old');
  fs.writeFileSync(file, 'original');
  await assert.rejects(applyPreparedWorkspaceHooks(plan, peer), /stale-snapshot/);
  assert.equal(snapshot(file), 'original');
});

test(
  'unsafe external output blocks publication and rollback until repaired',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { batch, file, root, accountHome } = fixture(t);
    const plan = prepareWorkspaceHooks(batch, () => ({
      changes: [{ file, before: 'original', after: 'updated' }],
      steps: [
        {
          files: [file],
          run() {
            fs.writeFileSync(file, 'intermediate');
            fs.chmodSync(file, 0o666);
            return 0;
          },
          verify: (_before, after) => after[0] === 'intermediate',
        },
      ],
      checkSource() {},
    }));
    await assert.rejects(applyPreparedWorkspaceHooks(plan, peer), /stale-snapshot/);
    assert.equal(snapshot(file), 'intermediate');
    const scope = { root, accountHome, targets: ['codex'] as const, hostPaths: [file] };
    assert.throws(() => recoverWorkspaceHooks(scope, peer), /Unsafe host hook path/);
    fs.chmodSync(file, 0o600);
    await recoverWorkspaceHooks(scope, peer);
    assert.equal(snapshot(file), 'original');
    assert.deepEqual(inspectWorkspaceHookOperation(batch), { pending: false });
  },
);
