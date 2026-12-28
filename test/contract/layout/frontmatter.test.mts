import { parseFrontmatter } from '../../../dist/layout/skills.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { applyLayout, planLayout } from 'promptopack';
import { input, put, scratch } from '../../support/fixtures.mts';

const md = (yaml: string) => `---\n${yaml}\n---\n# Skill\n`;
const invalid: [string, string, RegExp][] = [
  ['colon-space', 'name: sample\ndescription: task: details', /Nested mappings/],
  ['unmatched-quote', 'name: sample\ndescription: "unfinished', /Missing closing.*quote/],
  ['duplicate-key', 'name: sample\ndescription: first\ndescription: second', /unique/],
  ['numeric-name', 'name: 42\ndescription: details', /name.*string/],
  ['boolean-description', 'name: sample\ndescription: true', /description.*string/],
  ['sequence-description', 'name: sample\ndescription: [details]', /description.*string/],
  ['mapping-description', 'name: sample\ndescription: {task: details}', /description.*string/],
  ['missing-name', 'description: details', /missing name/],
  ['missing-description', 'name: sample', /missing description/],
  ['blank-name', 'name: " "\ndescription: details', /name.*non-empty/],
  ['blank-description', 'name: sample\ndescription: >', /description.*non-empty/],
  ['dirname-mismatch', 'name: different\ndescription: details', /different.*sample/],
  ['unknown-tag', 'name: sample\ndescription: !custom details', /Unresolved tag/],
  ['non-map', '[sample, details]', /mapping/],
];
const valid = [
  ['quoted', 'name: sample\ndescription: "task: details"', 'task: details'],
  ['single-quoted', "name: sample\ndescription: 'writer''s task'", "writer's task"],
  ['folded', 'name: sample\ndescription: >-\n  first line\n  second line', 'first line second line'],
  ['literal', 'name: sample\ndescription: |\n  first line\n  second line', 'first line\nsecond line\n'],
  ['multiline', 'name: sample\ndescription: first line\n  second line', 'first line second line'],
  ['quoted-multiline', 'name: sample\ndescription: "first line\n  second line"', 'first line second line'],
  ['crlf', 'name: sample\r\ndescription: >-\r\n  first line\r\n  second line', 'first line second line'],
  [
    'extra-fields',
    'name: sample\ndescription: details\nmetadata:\n  version: 2\nallowed-tools: [Read, Bash]',
    'details',
  ],
];
for (const [name, yaml, reason] of invalid) {
  test(`frontmatter rejects ${name} with source, file, location and reason`, () => {
    assert.throws(
      () =>
        parseFrontmatter(md(yaml), {
          source: 'fixture source',
          file: '/fixture/sample/SKILL.md',
          dirName: 'sample',
        }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /fixture source/);
        assert.match(error.message, /\/fixture\/sample\/SKILL.md:\d+:\d+/);
        assert.match(error.message, reason);
        return true;
      },
    );
  });
}
for (const [name, yaml, description] of valid) {
  test(`frontmatter preserves ${name} semantics`, () => {
    const parsed = parseFrontmatter(md(yaml), { dirName: 'sample' });
    assert.equal(parsed.name, 'sample');
    assert.equal(parsed.description, description);
  });
  if (name === 'extra-fields')
    test('frontmatter preserves additional fields', () => {
      const parsed = parseFrontmatter(md(yaml), { dirName: 'sample' });
      assert.deepEqual(parsed.metadata, { version: 2 });
      assert.deepEqual(parsed['allowed-tools'], ['Read', 'Bash']);
    });
}
for (const [reason, text] of [
  ['missing opening delimiter', '# no frontmatter\n'],
  ['missing closing delimiter', '---\nname: sample\ndescription: details\n'],
  ['invalid closing delimiter', '---\nname: sample\ndescription: details\n---oops\n'],
]) {
  test(`frontmatter rejects a ${reason}`, () => {
    assert.throws(() => parseFrontmatter(text, { dirName: 'sample' }));
  });
}

test('all four targets preserve selected skill bytes', async (t) => {
  const dir = scratch(t),
    root = path.join(dir, 'workspace');
  fs.mkdirSync(root);
  const sources = ['first', 'second', 'third'].map((source, i) => {
    const name = `skill-${i}`;
    const dirAbs = path.join(dir, source, name);
    const bytes = md(
      `name: ${name}\ndescription: >-\n  task: first line\n  second line\nmetadata:\n  version: 2`,
    );
    return { name, source, dirAbs, bytes, file: put(dirAbs, 'SKILL.md', bytes) };
  });
  for (const target of ['claude', 'cursor', 'codex', 'opencode'] as const) {
    const options = input(root, target, { skills: sources.map(({ bytes, file, ...entry }) => entry) });
    const initial = await applyLayout(planLayout(options));
    assert.equal(initial.written.length, 3);
    const repeated = await applyLayout(planLayout(options), initial.state);
    assert.deepEqual(repeated.state, initial.state);
    assert.deepEqual(repeated.updated, []);
    for (const item of sources) {
      const destination = path.join(root, `.${target}/skills/${item.name}/SKILL.md`);
      assert.equal(fs.readFileSync(destination, 'utf8'), item.bytes);
    }
  }
});

test('a mislabeled source fails planning with source context and no output writes', async (t) => {
  const dir = scratch(t),
    root = path.join(dir, 'workspace');
  fs.mkdirSync(root);
  const dirAbs = path.join(dir, 'fixture', 'sample'),
    bytes = md('name: sample\ndescription: details');
  const file = put(dirAbs, 'SKILL.md', bytes);
  const options = input(root, 'cursor', { skills: [{ name: 'sample', source: 'fixture source', dirAbs }] });
  await applyLayout(planLayout(options));
  fs.writeFileSync(file, md('name: different\ndescription: details'));
  assert.throws(
    () => planLayout(options),
    (error) =>
      error instanceof Error &&
      error.message.startsWith(`fixture source: ${file}:`) &&
      /SKILL.md:\d+:\d+: frontmatter:.*different.*sample/.test(error.message),
  );
  assert.equal(fs.readFileSync(path.join(root, '.cursor/skills/sample/SKILL.md'), 'utf8'), bytes);
  assert.deepEqual(fs.readdirSync(root), ['.cursor']);
});
