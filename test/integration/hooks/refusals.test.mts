import test from 'node:test';
import assert from 'node:assert/strict';

import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { snapshot } from '../../../dist/hooks/hook-journal.js';
import { assertHookOperationIdle } from '../../../dist/hooks/hook-operation.js';
import { applyWorkspaceHooks, planWorkspaceHooks, inspectWorkspaceHookOperation } from 'promptopack';
import { put, scratch } from '../../support/fixtures.mts';

function refused(action: () => unknown, expected?: RegExp) {
  try {
    action();
    return false;
  } catch (error) {
    return !expected || (error instanceof Error && expected.test(error.message));
  }
}

test('pending journals and ambiguous callback data block publication', (t) => {
  const root = realpathSync(scratch(t));
  const scope = { directory: root, pointers: [path.join(root, 'other-project')] };
  writeFileSync(path.join(root, 'pending.json'), 'journal published before any pointer');
  assert.ok(
    refused(() => assertHookOperationIdle(scope)),
    'another project detects the account journal before publishing pointers',
  );
  rmSync(path.join(root, 'pending.json'));

  const duplicates = '{"field":"a","field":"b"}';
  const document = put(root, '.claude/settings.json', duplicates);
  const receipt = path.join(root, '.promptopack/hooks/claude/ownership.json');
  const deliver = () =>
    applyWorkspaceHooks({
      root,
      target: 'claude',
      enabled: true,
      hooks: [{ owner: 'subject', event: 'SessionStart', command: 'one' }],
    });
  const lossless = refused(deliver, /Unsupported hook document encoding/);
  assert.ok(
    lossless && snapshot(document) === duplicates && snapshot(receipt) === null,
    'ambiguous JSON spelling prevents delivery before resaving user values',
  );

  rmSync(document);
  rmSync(receipt, { force: true });
  deliver();
  const previous = snapshot(receipt);
  const doubled = JSON.parse(snapshot(document)!);
  doubled.hooks.SessionStart.push(doubled.hooks.SessionStart[0]);
  const edited = JSON.stringify(doubled);
  writeFileSync(document, edited);
  const unique = refused(deliver, /ambiguous/);
  assert.ok(
    unique && snapshot(document) === edited && snapshot(receipt) === previous,
    'two exact callbacks refuse ownership without rewriting either file',
  );
});
const malformed = '{"fixture-opaque":(}';
const request = (root: string) => ({
  root,
  target: 'claude' as const,
  enabled: true,
  hooks: [],
  preferences: { disabledSkills: ['fixture'] },
});

test('malformed settings, receipts and pending pointers refuse with sanitized errors', (t) => {
  for (const [file, message, check] of [
    ['.claude/settings.json', 'Invalid hook document', (root: string) => applyWorkspaceHooks(request(root))],
    [
      '.promptopack/hooks/claude/preferences.json',
      'Invalid preference ownership',
      (root: string) => applyWorkspaceHooks(request(root)),
    ],
    [
      '.promptopack/hooks/pending',
      'Invalid workspace operation pointer',
      (root: string) => inspectWorkspaceHookOperation({ root }),
    ],
  ] as const) {
    const root = realpathSync(scratch(t));
    const protectedFile = put(root, file, malformed);
    assert.throws(
      () => check(root),
      (error) => error instanceof Error && error.constructor === Error && error.message === message,
    );
    assert.equal(snapshot(protectedFile), malformed);
    assert.equal(snapshot(path.join(root, '.promptopack/hooks/claude/ownership.json')), null);
  }
});

test('public inspection reports another project blocking the account before or after pointer publication', (t) => {
  const root = realpathSync(scratch(t)),
    home = realpathSync(scratch(t)),
    other = realpathSync(scratch(t));
  const dir = path.join(home, '.promptopack/account-hooks'),
    file = path.join(dir, 'transaction/pending.json');
  const [foreignPointer, accountPointer] = [
    path.join(other, '.promptopack/hooks/pending'),
    path.join(dir, 'pending'),
  ];
  const targets = [
    '.claude/settings.json',
    '.promptopack/hooks/claude/ownership.json',
    '.promptopack/hooks/claude/preferences.json',
  ].map((file) => path.join(other, file));
  const reference = JSON.stringify({
    id: 'abcdabcd-abcd-abcd-abcd-abcdabcdabcd',
    journal: file,
    pointers: [foreignPointer, accountPointer],
    targets,
    participant: 'fixture-private',
  });
  const journal = JSON.stringify({
    reference,
    participant: 'fixture-private',
    journal: {
      version: 1,
      phase: 'pending',
      targets: targets.map((file) => ({ file, before: 'fixture-opaque', after: null })),
    },
  });
  put(home, path.relative(home, file), journal);
  for (const published of [false, true]) {
    if (published) put(home, path.relative(home, accountPointer), reference);
    assert.deepEqual(inspectWorkspaceHookOperation({ root, accountHome: home }), {
      pending: false,
      blockedBy: 'another-project',
    });
    assert.deepEqual(inspectWorkspaceHookOperation({ root }), { pending: false });
    assert.deepEqual(inspectWorkspaceHookOperation({ root: other, accountHome: home }), {
      pending: true,
      targets: ['claude'],
      accountScoped: true,
    });
    const { root: _, ...selection } = request(root);
    const input = { root, selections: [selection], accountHome: home };
    for (const check of [planWorkspaceHooks, applyWorkspaceHooks]) {
      assert.throws(() => check(input), { message: 'Account hook operation pending in another project' });
    }
    assert.equal(snapshot(file), journal);
    assert.equal(snapshot(accountPointer), published ? reference : null);
    for (const target of targets) assert.equal(snapshot(target), null);
    assert.equal(snapshot(path.join(root, '.claude/settings.json')), null);
  }
});
