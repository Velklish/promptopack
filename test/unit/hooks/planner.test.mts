import { isDeepStrictEqual as equal } from 'node:util';
import assert from 'node:assert/strict';
import { planHooks } from '../../../dist/hooks/hook-plan.js';
import test from 'node:test';
const shell = { matcher: 'start', extra: 12 };
const callback = { command: 'sample', timeout: 5, type: 'command' };
const a = { owner: 'one', event: 'Start', shell, callback };
const b = { ...a, owner: 'two', callback: { ...callback, command: 'second' } };
const next = { ...a, callback: { ...callback, timeout: 6 } };
const foreign = { command: 'other', data: [2] };
const group = (hooks: unknown[]) => ({ ...shell, hooks });
const doc = (hooks: unknown[]) => ({
  keep: 1,
  hooks: { Start: [null, { hooks: [] }, group(hooks)], Other: 17 },
});
const run = (
  document: unknown,
  history: unknown,
  intents: unknown,
  target: Parameters<typeof planHooks>[0]['target'] = 'claude',
) =>
  planHooks({
    target,
    documentJson: document === null ? null : JSON.stringify(document),
    historyJson: history === null ? null : JSON.stringify(history),
    intentsJson: JSON.stringify(intents),
  });
const h = { kind: 'confirmed', entries: [a] };
const conflict = (r: ReturnType<typeof planHooks>, why: string) => !r.ok && r.reason === why;
for (const target of ['claude', 'codex'] as const) {
  const r = run(doc([foreign, callback, false]), h, [next, b], target);
  const expected = doc([foreign, next.callback, false]);
  expected.hooks.Start.push(group([b.callback]));
  test(`${target}: mixed group keeps foreign siblings, malformed data and order`, () => {
    assert.ok(r.ok && equal(r.document, expected) && equal(r.next, [next, b]));
  });
  const removed = run(doc([callback]), h, [], target);
  test(`${target}: removal keeps shell and empty groups`, () => {
    assert.ok(removed.ok && removed.shifted && equal(removed.document, doc([])));
  });
}
test('duplicate physical callback is ambiguous', () => {
  assert.ok(conflict(run(doc([callback, callback]), h, [a]), 'ambiguous'));
});
test('one slot cannot serve two owners', () => {
  assert.ok(conflict(run(doc([callback]), { ...h, entries: [a, { ...a, owner: 'two' }] }, []), 'ambiguous'));
});
test('changed timeout, event, shell, missing entry or file conflict', () => {
  assert.ok(
    [
      doc([next.callback]),
      { hooks: { Other: [group([callback])] } },
      { hooks: { Start: [{ hooks: [callback] }] } },
      doc([]),
      null,
    ].every((d) => conflict(run(d, h, [a]), 'missing')),
  );
});
test('new install refuses same command even with changed timeout', () => {
  assert.ok(conflict(run(doc([next.callback]), null, [a]), 'collision'));
});
test('indistinguishable desired entries conflict', () => {
  assert.ok(conflict(run(null, null, [a, { ...next, owner: 'two' }]), 'collision'));
});
test('history is not silently reset', () => {
  assert.ok(
    ['legacy', 'unfinished', 'unknown'].every((kind) =>
      conflict(run(null, { kind }, [a]), kind === 'unknown' ? 'corrupt-history' : kind),
    ),
  );
});
const flat = { ...a, shell: {} };
const read = { ...flat, callback: { ...callback, matcher: 'Read' } };
const exec = { ...flat, owner: 'two', callback: { ...callback, matcher: 'Shell' } };
const fresh = run(null, null, [read, exec], 'cursor');
test('fresh Cursor document carries version and distinct matchers', () => {
  assert.ok(
    fresh.ok && equal(fresh.document, { version: 1, hooks: { Start: [read.callback, exec.callback] } }),
  );
});
const existing = { hooks: { Start: [read.callback] } };
test('Cursor existing matcher discriminates collision independently of timeout', () => {
  assert.ok(
    run(existing, null, [exec], 'cursor').ok &&
      conflict(
        run(existing, null, [{ ...read, callback: { ...read.callback, timeout: 7 } }], 'cursor'),
        'collision',
      ),
  );
});
const raw = (documentJson: string | null, historyJson: string | null = null) =>
  planHooks({ target: 'claude', documentJson, historyJson, intentsJson: '[]' });
const prior = JSON.stringify(h).replace('"timeout":5', '"timeout":9007199254740992');
const modified = JSON.stringify(doc([callback])).replace('"timeout":5', '"timeout":9007199254740993');
test('raw rounded callback numbers cannot establish ownership', () => {
  assert.ok(conflict(raw(modified, prior), 'corrupt-history') && conflict(raw(modified), 'invalid-document'));
});
test('foreign numbers cannot lose precision in planned document', () => {
  assert.ok(
    ['9007199254740993', '0.10000000000000001', '1e-400'].every((n) =>
      conflict(raw(`{"foreign":${n}}`), 'invalid-document'),
    ) && raw('{"foreign":0.1}').ok,
  );
});
const cursor = run(
  { version: 1, hooks: { Start: [false, callback, foreign] } },
  { ...h, entries: [flat] },
  [],
  'cursor',
);
test('flat removal preserves user fields and siblings', () => {
  assert.ok(cursor.ok && equal(cursor.document, { version: 1, hooks: { Start: [false, foreign] } }));
});
test('malformed touched event refuses addition', () => {
  assert.ok(conflict(run({ hooks: { Start: false } }, null, [a]), 'invalid-document'));
});
test('invalid intent or history entry refused', () => {
  assert.ok(
    conflict(run(null, null, [{ ...a, typo: 1 }]), 'invalid-intents') &&
      conflict(run(null, { ...h, entries: [42] }, []), 'corrupt-history'),
  );
});
