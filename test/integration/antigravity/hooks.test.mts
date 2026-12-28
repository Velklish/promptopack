import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  applyPreparedWorkspaceHooks,
  applyWorkspace,
  applyWorkspaceHooks,
  inspectWorkspaceHookOperation,
  inspectWorkspaceHookOwnership,
  planWorkspaceHooks,
  prepareWorkspaceHooks,
  projectHookBatch,
  recoverWorkspaceHooks,
  verifyWorkspaceHookOwnership,
  WorkspaceHookVerificationError,
} from 'promptopack';
import { projectRules } from '../../../dist/delivery/exclude-plan.js';
import { put, scratch } from '../../support/fixtures.mts';

const target = 'antigravity';
const hook = { owner: 'demo', event: 'SessionStart', command: 'node start.js', timeout: 10 };
const callback = { type: 'command', command: hook.command, timeout: 10 };
const read = (file: string) => fs.readFileSync(file, 'utf8');
const json = (file: string) => JSON.parse(read(file));
const conflict = (code: string) => (error: unknown) =>
  error instanceof WorkspaceHookVerificationError && error.code === code;

function fixture(t: TestContext) {
  const root = fs.realpathSync(scratch(t));
  const scope = { root, target: target as typeof target, stateLocation: 'agents' as const };
  const input = { ...scope, enabled: true, hooks: [hook] };
  const document = path.join(root, '.agents/hooks.json');
  const receipt = path.join(root, '.agents/promptopack/hooks/antigravity/ownership.json');
  const write = (value: unknown) => put(root, '.agents/hooks.json', JSON.stringify(value));
  const disable = () => applyWorkspaceHooks({ ...input, enabled: false });
  return { root, scope, input, document, receipt, write, disable };
}

test('install, verify, move and retire an owned command and its empty document', (t) => {
  const { root, scope, input, document, receipt, disable } = fixture(t);
  const batch = projectHookBatch(root, { antigravity: [hook] });
  assert.equal(planWorkspaceHooks(batch).changed, true);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.deepEqual(applyWorkspaceHooks(batch), { changed: true, shifted: false });
  assert.deepEqual(json(document), { promptopack: { SessionStart: [callback] } });
  const state = json(receipt);
  assert.equal(state.version, 2);
  assert.equal(state.createdDocument, true);
  assert.deepEqual(state.entries, [
    { owner: hook.owner, event: hook.event, shell: { group: 'promptopack' }, callback },
  ]);
  const before = [document, receipt].map(read);
  assert.equal(applyWorkspaceHooks(input).changed, false);
  assert.deepEqual([document, receipt].map(read), before);
  assert.deepEqual(inspectWorkspaceHookOwnership(scope), { owners: ['demo'], released: [] });
  assert.equal(verifyWorkspaceHookOwnership(scope).status, 'verified');
  const verified = verifyWorkspaceHookOwnership({ ...scope, wanted: input });
  assert.equal(verified.status, 'equivalent');
  verified.assertCurrent();
  const moved = { ...input, hooks: [{ ...hook, group: 'demo.tools' }] };
  assert.equal(verifyWorkspaceHookOwnership({ ...scope, wanted: moved }).status, 'mismatch');
  assert.equal(applyWorkspaceHooks(moved).shifted, true);
  assert.throws(verified.assertCurrent, conflict('stale-snapshot'));
  assert.deepEqual(json(document), { 'demo.tools': { SessionStart: [callback] } });
  assert.equal(disable().changed, true);
  assert.equal(fs.existsSync(document), false, 'retire an empty owned document');
  assert.equal(json(receipt).createdDocument, false);
  assert.deepEqual(json(receipt).entries, []);
  assert.equal(disable().changed, false);
});

test('retirement preserves pre-existing documents, groups, event arrays and foreign fields', (t) => {
  for (const original of [
    {},
    { promptopack: {} },
    { promptopack: { SessionStart: [] } },
    { promptopack: { SessionStart: [{ command: 'manual', extra: true }], enabled: true }, hooks: 1, other: {} },
  ]) {
    const { input, document, receipt, write, disable } = fixture(t);
    write(original);
    applyWorkspaceHooks(input);
    assert.equal(json(receipt).createdDocument, false);
    disable();
    assert.deepEqual(json(document), original, 'keep pre-existing containers');
  }
});

test('unrelated edits preserve foreign data while owned empty groups and events are pruned', (t) => {
  const { input, document, receipt, write, disable } = fixture(t);
  const second = { ...hook, owner: 'second', command: 'second', group: 'custom' };
  const third = { ...second, owner: 'third', command: 'third', event: 'Stop' };
  const selection = { ...input, hooks: [hook, second, third] };
  applyWorkspaceHooks(selection);
  assert.equal(json(receipt).createdDocument, true);
  const doc = json(document);
  const manual = { command: 'manual', type: 'command', extra: { enabled: false } };
  doc.custom.Stop.unshift(manual);
  doc.custom.note = 'keep';
  doc.foreign = { SessionStart: [manual], Other: [] };
  doc.version = 2;
  write(doc);
  assert.equal(applyWorkspaceHooks(selection).changed, false);
  disable();
  assert.deepEqual(
    json(document),
    {
      custom: { Stop: [manual], note: 'keep' },
      foreign: doc.foreign,
      version: 2,
    },
    'prune only empty owned containers after foreign edits',
  );
});

test('manual commands collide across all groups without granting ownership', (t) => {
  const { scope, input, document, receipt, write } = fixture(t);
  for (const group of ['promptopack', 'manual', 'hooks', '__proto__']) {
    write({ first: {}, [group]: { SessionStart: [{ ...callback, timeout: 2, extra: true }] } });
    const before = read(document);
    assert.equal(verifyWorkspaceHookOwnership(scope).status, 'missing-receipt');
    assert.equal(inspectWorkspaceHookOwnership(scope), null);
    assert.throws(
      () => planWorkspaceHooks(input),
      conflict('callback-collision'),
      'detect a manual command in every group',
    );
    assert.throws(() => applyWorkspaceHooks(input), conflict('callback-collision'));
    assert.equal(read(document), before);
    assert.equal(fs.existsSync(receipt), false);
  }
  write({ manual: { Stop: [callback] } });
  const duplicate = { ...hook, owner: 'other', group: 'other' };
  assert.throws(
    () => planWorkspaceHooks({ ...input, hooks: [hook, duplicate] }),
    conflict('callback-collision'),
  );
  applyWorkspaceHooks(input);
  const mixed = { ...json(document), another: { SessionStart: [callback] } };
  write(mixed);
  assert.deepEqual(verifyWorkspaceHookOwnership(scope), { status: 'conflict', code: 'callback-collision' });
  assert.throws(() => applyWorkspaceHooks(input), conflict('callback-collision'));
  applyWorkspaceHooks({ ...input, enabled: false });
  assert.deepEqual(json(document), { manual: mixed.manual, another: mixed.another });
});

test('only an explicit legacy snapshot imports an existing callback, without claiming its containers', (t) => {
  const { scope, input, document, receipt, write, disable } = fixture(t);
  const legacyHook = { ...hook, group: 'previous' };
  const selection = { ...input, hooks: [legacyHook] };
  write({ previous: { SessionStart: [callback] }, manual: { Stop: [callback] } });
  const original = read(document);
  const legacy = { documentSha256: createHash('sha256').update(original).digest('hex'), hooks: [legacyHook] };
  assert.throws(() => planWorkspaceHooks(selection), conflict('callback-collision'));
  assert.throws(
    () => applyWorkspaceHooks({ ...selection, legacy: { ...legacy, documentSha256: '0'.repeat(64) } }),
    /snapshot changed/,
  );
  applyWorkspaceHooks({ ...selection, legacy });
  assert.equal(read(document), original);
  assert.equal(json(receipt).createdDocument, false);
  assert.equal(verifyWorkspaceHookOwnership({ ...scope, wanted: selection }).status, 'equivalent');
  applyWorkspaceHooks({ ...selection, release: [hook.owner] });
  assert.equal(verifyWorkspaceHookOwnership({ ...scope, wanted: selection }).status, 'released');
  assert.equal(disable().changed, false);
  assert.equal(read(document), original);
  applyWorkspaceHooks({ ...selection, restore: [hook.owner] });
  disable();
  assert.deepEqual(json(document), { previous: { SessionStart: [] }, manual: { Stop: [callback] } });
});

test('drift, relocation, duplicate callbacks and invalid receipt groups fail closed', (t) => {
  const { scope, input, document, receipt, write, disable } = fixture(t);
  applyWorkspaceHooks(input);
  const state = read(receipt);
  const original = json(document);
  for (const [value, code] of [
    [{ promptopack: { SessionStart: [{ ...callback, timeout: 11 }] } }, 'missing-callback'],
    [{ other: original.promptopack }, 'missing-callback'],
    [{ promptopack: { SessionStart: [callback, callback] } }, 'ambiguous-callback'],
  ] as const) {
    write(value);
    assert.deepEqual(verifyWorkspaceHookOwnership(scope), { status: 'conflict', code });
    assert.throws(disable, conflict(code));
    assert.deepEqual(json(document), value);
    assert.equal(read(receipt), state);
  }
  write(original);
  const invalid = json(receipt);
  invalid.entries[0].shell.group = 'constructor';
  fs.writeFileSync(receipt, JSON.stringify(invalid));
  assert.throws(disable, conflict('invalid-receipt'));
  assert.deepEqual(json(document), original);
});

test('invalid input and unsafe JSON cannot change a hook document', (t) => {
  const { root, input, document, receipt } = fixture(t);
  for (const group of ['', ' ', 'a\nb', '__proto__', 'prototype', 'constructor', 'toString', null, 1]) {
    assert.throws(
      () => planWorkspaceHooks({ ...input, hooks: [{ ...hook, group: group as string }] }),
      TypeError,
    );
  }
  for (const other of ['claude', 'codex', 'cursor'] as const)
    assert.throws(
      () => planWorkspaceHooks({ ...input, target: other, hooks: [{ ...hook, group: 'custom' }] }),
      TypeError,
    );
  assert.throws(() => planWorkspaceHooks({ ...input, hooks: [{ ...hook, matcher: 'start' }] }), TypeError);
  assert.throws(() => planWorkspaceHooks({ ...input, preferences: {} }), /Unsupported hook preferences/);
  for (const text of [
    '',
    ' ',
    '{',
    '[]',
    'null',
    '{"promptopack":false}',
    '{"promptopack":{"SessionStart":{}}}',
    '{"x":{},"x":{}}',
    '{"x":{"a":1,"a":2}}',
    '{"x":9007199254740993}',
    '{"x":1e-400}',
  ]) {
    put(root, '.agents/hooks.json', text);
    assert.throws(
      () => applyWorkspaceHooks(input),
      /Invalid hook document|Unsupported hook document encoding|invalid-document/,
    );
    assert.equal(read(document), text);
    assert.equal(fs.existsSync(receipt), false);
  }
});

test('project excludes follow the Antigravity selection', () => {
  const rules = (hooks: Parameters<typeof projectRules>[1]) =>
    projectRules({ version: 1, targets: {} }, hooks).filter((row) => row.key === 'pack.antigravity.hooks');
  const rule = { key: 'pack.antigravity.hooks', pattern: '/.agents/hooks.json' };
  assert.deepEqual(rules({ antigravity: [hook] }), [{ ...rule, action: 'ensure' }]);
  assert.deepEqual(rules({ antigravity: [] }), [{ ...rule, action: 'remove' }]);
  assert.deepEqual(rules({}), []);
});

test('workspace applies and retires the Git rule with the protected hook document', async (t) => {
  const { root, document, receipt } = fixture(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  const exclude = path.join(root, '.git/info/exclude');
  const workspace = {
    root,
    targets: [target] as const,
    skills: [],
    rules: [],
    subagents: [],
    servers: [],
    gitExclude: true,
  };
  await applyWorkspace({ ...workspace, hooks: { antigravity: [hook] } });
  assert.equal(git('check-ignore', '.agents/hooks.json').trim(), '.agents/hooks.json');
  assert.match(read(exclude), /pack\.antigravity\.hooks/);
  assert.deepEqual(json(document), { promptopack: { SessionStart: [callback] } });
  await applyWorkspace({ ...workspace, hooks: { antigravity: [] } });
  assert.equal(fs.existsSync(document), false);
  assert.deepEqual(json(receipt).entries, []);
  assert.doesNotMatch(read(exclude), /pack\.antigravity\.hooks/);
});

test('a participant refusal rolls back the document and receipt together', async (t) => {
  const { scope, input, document, receipt } = fixture(t);
  applyWorkspaceHooks(input);
  const before = [document, receipt].map(read);
  const update = prepareWorkspaceHooks({ ...input, hooks: [{ ...hook, group: 'changed' }] });
  const decisions: string[] = [];
  await assert.rejects(
    applyPreparedWorkspaceHooks(update, {
      id: 'refusal',
      async stage() {},
      async beforeCommit() {
        assert.deepEqual(json(document), { changed: { SessionStart: [callback] } });
        assert.notEqual(read(receipt), before[1]);
        throw Error('participant refused');
      },
      async finish(_id, decision) {
        decisions.push(decision);
      },
    }),
    /participant refused/,
  );
  assert.deepEqual(decisions, ['rollback']);
  assert.deepEqual([document, receipt].map(read), before);
  assert.equal(inspectWorkspaceHookOperation(scope).pending, false);
});

for (const orphan of [false, true]) {
  async function interruptAntigravity(t: TestContext) {
    const { root, scope, input, document, receipt } = fixture(t);
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { applyPreparedWorkspaceHooks, prepareWorkspaceHooks } from 'promptopack';
      await applyPreparedWorkspaceHooks(prepareWorkspaceHooks(JSON.parse(process.argv[1])), {
        id: 'demo', async stage() {}, async beforeCommit() { process.exit(72); }, async finish() {}
      });
    `,
        JSON.stringify(input),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(child.status, 72, child.stderr);
    return { root, scope, input, document, receipt };
  }

  test(orphan ? 'reconcile a lost journal with exact evidence' : 'recover a crash before commit', async (t) => {
    const { root, scope, input, document, receipt } = await interruptAntigravity(t);
    assert.deepEqual(inspectWorkspaceHookOperation(scope), { pending: true, targets: [target] });
    assert.deepEqual(verifyWorkspaceHookOwnership(scope), { status: 'conflict', code: 'pending-operation' });
    const decisions: string[] = [];
    const peer = {
      id: 'demo',
      async stage() {
        assert.fail('unexpected staging');
      },
      async finish(_id: string, decision: string) {
        decisions.push(decision);
      },
      async verifyReconciliation(_id: string, digest: string) {
        assert.equal(digest, 'a'.repeat(64));
      },
    };
    if (orphan) {
      fs.unlinkSync(path.join(root, '.agents/promptopack/hooks/transaction/pending.json'));
      const pending = inspectWorkspaceHookOperation({ ...scope, evidence: true });
      assert.ok(pending.pending && pending.reconciliation);
      const { reconciliation } = pending;
      const { operationId, evidence } = reconciliation;
      assert.deepEqual(
        evidence.map(({ target, part }) => [target, part]),
        [
          [target, 'document'],
          [target, 'ownership'],
        ],
      );
      const recover = (items: typeof evidence) =>
        recoverWorkspaceHooks(
          {
            ...scope,
            targets: [target],
            reconcile: {
              operationId,
              evidence: items,
              participantSha256: 'a'.repeat(64),
              documents: [{ target, action: 'accept' }],
            },
          },
          peer,
        );
      assert.throws(() => recover(evidence.slice(1)), /does not match protected targets/);
      await recover(evidence);
      assert.deepEqual(decisions, ['commit']);
      assert.equal(verifyWorkspaceHookOwnership({ ...scope, wanted: input }).status, 'equivalent');
    } else {
      await recoverWorkspaceHooks(scope, peer);
      assert.deepEqual(decisions, ['rollback']);
      assert.equal(fs.existsSync(document), false);
      assert.equal(fs.existsSync(receipt), false);
    }
    assert.equal(inspectWorkspaceHookOperation(scope).pending, false);
  });
}

test('releasing one owner cannot claim temporarily missing containers of another owner', (t) => {
  const { scope, input, document, receipt, write, disable } = fixture(t);
  const second = { ...hook, owner: 'second', group: 'shared', command: 'second' };
  const shared = { SessionStart: [] };
  write({ shared });
  applyWorkspaceHooks({ ...input, hooks: [hook, second] });
  const installed = json(document);
  write({ promptopack: installed.promptopack });
  applyWorkspaceHooks({ ...scope, enabled: true, mode: 'ownership', hooks: [], release: [hook.owner] });
  assert.deepEqual(json(receipt).structure.containers.shared, { created: false, events: [] });
  write(installed);
  disable();
  assert.deepEqual(json(document), { promptopack: installed.promptopack, shared });
});
