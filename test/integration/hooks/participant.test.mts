import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scratch, put } from '../../support/fixtures.mts';
import {
  applyWorkspaceHooks,
  applyPreparedWorkspaceHooks,
  prepareWorkspaceHooks,
  recoverWorkspaceHooks,
  inspectWorkspaceHookOperation,
  inspectWorkspaceHookOwnership,
} from 'promptopack';

const file = fileURLToPath(import.meta.url);
const foreign = { hooks: [{ type: 'command', command: 'printf foreign' }] };
function participant(root: string, crash?: string) {
  const manifest = path.join(root, 'manifest'),
    alias = path.join(root, 'alias'),
    journal = path.join(root, 'peer.json');
  return {
    id: 'fixture-layout',
    async stage(id: string) {
      fs.writeFileSync(
        journal,
        JSON.stringify({ id, manifest: fs.readFileSync(manifest, 'utf8'), link: fs.readlinkSync(alias) }),
        { flag: 'wx' },
      );
      fs.writeFileSync(manifest, 'second');
      fs.unlinkSync(alias);
      fs.symlinkSync('second', alias);
      if (crash === 'stage') process.exit(71);
    },
    async finish(id: string, decision: string) {
      if (!fs.existsSync(journal)) return;
      const before = JSON.parse(fs.readFileSync(journal, 'utf8'));
      assert.equal(id, before.id);
      if (crash === 'finish') process.exit(72);
      if (decision === 'rollback') {
        fs.writeFileSync(manifest, before.manifest);
        fs.unlinkSync(alias);
        fs.symlinkSync(before.link, alias);
      }
      fs.unlinkSync(journal);
    },
  };
}
if (process.argv[2] === 'late-child') {
  const [, , , root] = process.argv;
  await applyPreparedWorkspaceHooks(prepareWorkspaceHooks(lateInput(root)), lateParticipant(root, 'kill'));
} else if (process.argv[2] === 'child') {
  const [, , , root, phase, accountHome] = process.argv;
  const scope = { root, target: 'claude' as const },
    peer = participant(root, phase);
  const selection = {
    target: scope.target,
    enabled: true,
    hooks: [{ owner: 'fixture', command: 'sample', event: 'SessionStart' }],
  };
  if (phase === 'recover')
    await recoverWorkspaceHooks(accountHome ? { root, targets: ['claude'], accountHome } : scope, peer);
  else
    await applyPreparedWorkspaceHooks(
      prepareWorkspaceHooks(
        accountHome ? { root, accountHome, selections: [selection] } : { root, ...selection },
      ),
      peer,
    );
} else
  for (const phase of ['stage', 'finish']) {
    test(`participant recovery after interruption during ${phase} preserves the hook decision`, (t) => {
      const root = fs.realpathSync(scratch(t));
      for (const name of ['first', 'second']) fs.mkdirSync(path.join(root, name));
      fs.writeFileSync(path.join(root, 'manifest'), 'first');
      fs.symlinkSync('first', path.join(root, 'alias'));
      const accountHome = phase === 'finish' ? path.join(root, 'first') : undefined;
      const run = (phase: string) =>
        spawnSync(process.execPath, [file, 'child', root, phase, ...(accountHome ? [accountHome] : [])], {
          encoding: 'utf8',
        });
      assert.equal(run(phase).status, phase === 'stage' ? 71 : 72);
      assert.deepEqual(inspectWorkspaceHookOperation({ root, accountHome }), {
        pending: true,
        targets: ['claude'],
        ...(accountHome && { accountScoped: true }),
      });
      if (accountHome)
        assert.throws(
          () =>
            recoverWorkspaceHooks({
              root,
              targets: ['claude'],
              accountHome: path.join(root, 'second'),
            }),
          /account does not match/,
        );
      assert.throws(
        () =>
          recoverWorkspaceHooks(
            accountHome ? { root, targets: ['claude'], accountHome } : { root, target: 'claude' },
          ),
        /original transaction participant/,
      );
      const retry = run('recover');
      assert.equal(retry.status, 0, retry.stderr);
      const expected = phase === 'stage' ? 'first' : 'second';
      assert.equal(fs.readFileSync(path.join(root, 'manifest'), 'utf8'), expected);
      assert.equal(fs.readlinkSync(path.join(root, 'alias')), expected);
      assert.equal(fs.existsSync(path.join(root, '.claude/settings.json')), phase === 'finish');
      assert.equal(fs.existsSync(path.join(root, 'peer.json')), false);
      assert.deepEqual(inspectWorkspaceHookOperation({ root, accountHome }), { pending: false });
    });
  }
function lateInput(root: string, command = 'updated') {
  return {
    root,
    selections: (['claude', 'cursor'] as const).map((target) => ({
      target,
      enabled: true,
      hooks: [{ owner: 'fixture', event: 'SessionStart', command }],
      ...(target === 'claude' ? { preferences: { disabledSkills: [command] } } : {}),
    })),
  };
}

function images(root: string) {
  return [
    '.claude/settings.json',
    '.cursor/hooks.json',
    '.promptopack/hooks/claude/ownership.json',
    '.promptopack/hooks/cursor/ownership.json',
    '.promptopack/hooks/claude/preferences.json',
  ].map((file) => fs.readFileSync(path.join(root, file)));
}
function lateParticipant(root: string, phase: string, decisions: string[] = []) {
  const peer = participant(root);
  const manifest = path.join(root, 'manifest');
  return {
    ...peer,
    async beforeCommit() {
      for (const bytes of images(root)) assert.match(bytes.toString(), /updated/);
      if (fs.existsSync(path.join(root, 'foreign-fixture'))) {
        const settings = JSON.parse(images(root)[0].toString());
        assert.deepEqual(settings.hooks.Stop, [foreign]);
      }
      fs.writeFileSync(manifest, 'late');
      if (phase === 'reject') throw new Error('Late fixture failure');
      if (phase === 'kill') process.kill(process.pid, 'SIGKILL');
    },
    async finish(id: string, decision: string) {
      assert.equal(fs.readFileSync(manifest, 'utf8'), 'late');
      decisions.push(decision);
      await peer.finish(id, decision);
    },
  };
}

if (!process.argv[2])
  for (const phase of ['reject', 'kill']) {
    if (phase === 'kill' && process.platform === 'win32') continue;
    function installParticipant(t: TestContext) {
      const root = fs.realpathSync(scratch(t));
      for (const name of ['first', 'second']) fs.mkdirSync(path.join(root, name));
      const manifest = path.join(root, 'manifest'),
        alias = path.join(root, 'alias'),
        journal = path.join(root, 'peer.json');
      fs.writeFileSync(manifest, 'first');
      fs.symlinkSync('first', alias);
      put(root, 'foreign-fixture', '');
      put(root, '.claude/settings.json', JSON.stringify({ hooks: { Stop: [foreign] } }));
      applyWorkspaceHooks(lateInput(root, 'original'));
      const before = images(root),
        decisions: string[] = [];
      return { root, manifest, alias, journal, before, decisions };
    }

    test(`late participant ${phase} restores exact files and can retry`, async (t) => {
      const { root, manifest, alias, journal, before, decisions } = installParticipant(t);
      if (phase === 'reject') {
        await assert.rejects(
          applyPreparedWorkspaceHooks(
            prepareWorkspaceHooks(lateInput(root)),
            lateParticipant(root, phase, decisions),
          ),
          /Late fixture failure/,
        );
      } else {
        const child = spawnSync(process.execPath, [file, 'late-child', root], {
          encoding: 'utf8',
          timeout: 10_000,
          killSignal: 'SIGKILL',
        });
        assert.equal(child.error, undefined);
        assert.equal(child.signal, 'SIGKILL', child.stderr);
        const interrupted = images(root);
        for (const bytes of interrupted) assert.match(bytes.toString(), /updated/);
        assert.equal(fs.readFileSync(manifest, 'utf8'), 'late');
        assert.equal(fs.readlinkSync(alias), 'second');
        assert.deepEqual(inspectWorkspaceHookOperation({ root }), {
          pending: true,
          targets: ['claude', 'cursor'],
        });
        const scope = { root, targets: ['claude', 'cursor'] as const },
          peer = lateParticipant(root, 'recover', decisions);
        await assert.rejects(
          recoverWorkspaceHooks(scope, { ...peer, id: 'unrelated' }),
          /original transaction participant/,
        );
        assert.deepEqual(images(root), interrupted);
        assert.ok(fs.existsSync(journal));
        await recoverWorkspaceHooks(scope, peer);
      }
      assert.deepEqual(decisions, ['rollback']);
      assert.deepEqual(images(root), before);
      assert.equal(fs.readFileSync(manifest, 'utf8'), 'first');
      assert.equal(fs.readlinkSync(alias), 'first');
      assert.equal(fs.existsSync(journal), false);
      assert.equal(inspectWorkspaceHookOperation({ root }).pending, false);

      await applyPreparedWorkspaceHooks(
        prepareWorkspaceHooks(lateInput(root)),
        lateParticipant(root, 'retry', decisions),
      );
      assert.deepEqual(decisions, ['rollback', 'commit']);
      for (const bytes of images(root)) assert.match(bytes.toString(), /updated/);
      assert.deepEqual(inspectWorkspaceHookOwnership({ root, target: 'cursor' }), {
        owners: ['fixture'],
        released: [],
      });
      assert.equal(fs.readFileSync(manifest, 'utf8'), 'late');
      assert.equal(fs.readlinkSync(alias), 'second');
      assert.equal(fs.existsSync(journal), false);
      assert.equal(inspectWorkspaceHookOperation({ root }).pending, false);
    });
  }

if (!process.argv[2] && process.platform !== 'win32') {
  function interruptParticipant(t: TestContext) {
    const root = fs.realpathSync(scratch(t));
    for (const name of ['first', 'second']) fs.mkdirSync(path.join(root, name));
    const manifest = put(root, 'manifest', 'first'),
      peerJournal = path.join(root, 'peer.json');
    const alias = path.join(root, 'alias');
    fs.symlinkSync('first', alias);
    applyWorkspaceHooks(lateInput(root, 'original'));
    const child = spawnSync(process.execPath, [file, 'late-child', root], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    const pointer = path.join(root, '.promptopack/hooks/pending');
    const recorded = fs.readFileSync(pointer);
    fs.unlinkSync(path.join(root, '.promptopack/hooks/transaction/pending.json'));
    const pending = inspectWorkspaceHookOperation({ root, evidence: true });
    assert.ok(pending.pending && pending.reconciliation);
    const { targets, reconciliation } = pending;
    assert.equal(reconciliation.supported, true);
    assert.equal(reconciliation.participantRequired, true);
    assert.equal(reconciliation.evidence.length, 5);
    return { root, manifest, peerJournal, alias, pointer, recorded, targets, reconciliation };
  }

  test('orphan accepts only checked targets and the original participant candidate', async (t) => {
    const { root, manifest, peerJournal, alias, pointer, recorded, targets, reconciliation } =
      interruptParticipant(t);
    const decisions: string[] = [];
    const digest = () => createHash('sha256').update(fs.readFileSync(peerJournal)).digest('hex');
    const candidate = images(root);
    let checked = 0;
    const peer = {
      ...lateParticipant(root, 'recover', decisions),
      async verifyReconciliation(operationId: string, expected: string) {
        checked++;
        assert.equal(operationId, JSON.parse(fs.readFileSync(peerJournal, 'utf8')).id);
        if (digest() !== expected) throw new Error('Participant evidence does not match');
        assert.deepEqual(images(root), candidate);
        assert.equal(fs.readFileSync(manifest, 'utf8'), 'late');
        assert.equal(fs.readlinkSync(alias), 'second');
      },
    };
    const proof = {
      operationId: reconciliation.operationId,
      evidence: reconciliation.evidence,
      documents: targets.map((target) => {
        assert.ok(target === 'claude' || target === 'cursor');
        return { target, action: 'accept' as const };
      }),
      participantSha256: digest(),
    };
    const run = (reconcile: typeof proof, participant: typeof peer) =>
      recoverWorkspaceHooks({ root, targets, reconcile }, participant);
    assert.throws(
      () => run({ ...proof, evidence: proof.evidence.slice(1) }, peer),
      /does not match protected targets/,
    );
    assert.throws(() => run(proof, { ...peer, id: 'unrelated' }), /original participant/);
    assert.equal(checked, 0);
    await assert.rejects(
      run({ ...proof, participantSha256: '0'.repeat(64) }, peer),
      /Participant evidence does not match/,
    );
    assert.deepEqual(fs.readFileSync(pointer), recorded);
    assert.deepEqual(images(root), candidate);
    assert.deepEqual(decisions, []);
    await run(proof, peer);
    assert.equal(checked, 2);
    assert.deepEqual(decisions, ['commit']);
    assert.equal(fs.existsSync(peerJournal), false);
    assert.equal(fs.existsSync(pointer), false);
    assert.deepEqual(images(root), candidate);
  });
}
