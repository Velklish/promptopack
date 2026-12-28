import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { planLayout } from '../../../dist/layout/plan.js';
import { input, scratch } from '../../support/fixtures.mts';
test('Cursor: readonly applies only to a nonempty read-only tool list', (t) => {
  for (const tools of [[], ['edit'], ['read', 'grep']]) {
    const [file] = planLayout(
      input(scratch(t), 'cursor', {
        subagents: [{ name: 'example', description: 'first: next', prompt: 'Body', tools }],
      }),
    ).files;
    const fm = parse(file.content.toString().split('---')[1]);
    assert.equal(fm.description, 'first: next');
    assert.equal(fm.readonly, tools.some((tool) => tool === 'read') || undefined);
  }
});
