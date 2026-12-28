import type { TestContext } from 'node:test';
import { collectSelectedContent, renderedSkillFiles } from '../../../dist/layout/skill-activation.js';
import { skillTree } from '../../../dist/layout/skill-tree.js';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'smol-toml';
import {
  applyWorkspace,
  prepareWorkspace,
  inspectRecovery,
  loadManifest,
  parseModels,
  harnesses,
  prepareMcp,
  planProjectMcp,
  parseDeclaration,
  resolveActivation,
  bundledAssets,
} from 'promptopack';
import { put, scratch } from '../../support/fixtures.mts';
const read = (file: string) => readFileSync(file, 'utf8');
const json = (file: string) => JSON.parse(read(file));
function example(t: TestContext) {
  const root = realpathSync(scratch(t));
  const skill = put(root, 'inputs/demo/SKILL.md', '---\nname: demo\ndescription: Check a folder\n---\nHello');
  const spec = {
    root,
    targets: harnesses.map((h) => h.target),
    skills: [{ name: 'demo', dirAbs: path.dirname(skill) }],
    subagents: [{ name: 'reader', description: 'Read only', prompt: 'Read a file' }],
    rules: bundledAssets.workspaceRules,
    servers: [{ name: 'sample', definition: { url: 'https://example.org/mcp' } }],
    policy: { cli: 'custom' },
    selection: { requiredSkills: new Set<string>(), choices: new Map([['demo', 'explicit-only' as const]]) },
  };
  return { root, skill, spec };
}
test('all six harnesses share one ownership transaction and can retire outputs', async (t) => {
  const { root, skill, spec } = example(t);
  assert.deepEqual(spec.targets.sort(), ['antigravity', 'claude', 'codex', 'cursor', 'grok', 'opencode']);
  assert.deepEqual(Object.keys(bundledAssets), ['workspaceRules', 'askingQuestions']);
  put(root, '.mcp.json', '{"mcpServers":{"other":{"command":"local"}}}');
  const state = await applyWorkspace(spec);
  assert.deepEqual(loadManifest(root), JSON.parse(JSON.stringify(state)));
  for (const harness of harnesses) {
    assert.match(read(path.join(root, harness.skillsDir, 'demo/SKILL.md')), /disable-model-invocation: true/);
    assert.ok(existsSync(path.join(root, harness.agentsDir, 'reader.' + harness.ext)));
    assert.ok(existsSync(path.join(root, harness.configPath)));
  }
  assert.doesNotMatch(read(skill), /disable-model/);
  assert.match(
    read(path.join(root, '.codex/skills/demo/agents/openai.yaml')),
    /allow_implicit_invocation: false/,
  );
  assert.equal(
    JSON.parse(JSON.stringify(parse(read(path.join(root, '.codex/config.toml'))))).mcp_servers['custom-sample']
      .url,
    'https://example.org/mcp',
  );
  assert.equal(
    json(path.join(root, '.agents/mcp_config.json')).mcpServers.sample.serverUrl,
    'https://example.org/mcp',
  );
  assert.deepEqual((await prepareWorkspace(spec)).writes, []);
  await applyWorkspace({ ...spec, targets: [] });
  assert.deepEqual(json(path.join(root, '.mcp.json')), { mcpServers: { other: { command: 'local' } } });
  assert.equal(existsSync(path.join(root, '.codex/skills/demo/SKILL.md')), false);
});
test('staging refuses stale input and cannot destroy an external edit', async (t) => {
  const { root, spec } = example(t);
  const plan = await prepareWorkspace(spec);
  put(root, 'inputs/demo/SKILL.md', 'changed');
  await assert.rejects(plan.apply(), /Stale source/);
  assert.equal(existsSync(path.join(root, '.agents/manifest.json')), false);
  assert.deepEqual(inspectRecovery(root).layouts, []);
});
test('source locks, required selection, hints and explicit policy precedence', (t) => {
  const { spec, root } = example(t);
  const selected = collectSelectedContent(spec.skills, {
    ...spec.selection,
    requiredSkills: new Set(['demo']),
    disabled: new Set(['demo']),
  });
  assert.equal(selected[0].activation, 'auto');
  assert.equal(resolveActivation({ autoOnly: true }, false, 'explicit-only').activation, 'auto');
  assert.match(
    renderedSkillFiles(spec.skills[0].dirAbs, 'name-only', { codex: false, hint: 'Check' }).get('SKILL.md')!,
    /description: Check\n/,
  );
  put(root, 'inputs/demo/agents/openai.yaml', 'policy:\n  allow_implicit_invocation: false\n');
  assert.equal(
    collectSelectedContent(spec.skills, { requiredSkills: new Set(['demo']) })[0].activation,
    'explicit-only',
  );
  assert.throws(() => collectSelectedContent([], { requiredSkills: new Set(['demo']) }), /Missing required/);
  put(root, 'inputs/demo/agents/openai.yaml', 'invalid: [');
  assert.throws(() => collectSelectedContent(spec.skills, spec.selection));
  symlinkSync('SKILL.md', path.join(root, 'inputs/demo/alias'));
  assert.equal(skillTree(spec.skills[0].dirAbs), null);
});
test('prepared MCP isolates personal secrets, consumer overrides and rejected servers', (t) => {
  const root = scratch(t);
  const server = { name: 'probe', definition: { command: 'reader', env: { KEY: '${MCP_SECRET_KEY}' } } };
  const inputs = [
    server,
    { name: 'private', personal: true, definition: { command: 'local' } },
    { name: 'restricted', definition: { command: 'local' }, readers: ['codex'] as const },
    { name: 'special', definition: { command: 'x' }, overrides: { cursor: { command: 'y' } } },
  ];
  const policy = {
    allowLocalMcp: false,
    approve: (target: string, entry: { name: string }) => target !== 'cursor' || entry.name !== 'probe',
  };
  const { shared, native } = prepareMcp(inputs, ['codex', 'cursor'], policy);
  assert.deepEqual(shared, []);
  assert.deepEqual(
    native.get('cursor')!.map((e) => 'command' in e.definition && e.definition.command),
    ['y'],
  );
  assert.equal(native.get('codex')![0].name, 'promptopack-probe');
  assert.equal(prepareMcp([server], ['cursor'], { secretPrefix: 'CUSTOM_' }).shared.length, 1);
  const file = planProjectMcp(root, 'antigravity', [
    {
      name: 'web',
      definition: { url: 'https://example.org', headers: { Authorization: '${MCP_SECRET_KEY}' } },
    },
  ]).files[0];
  assert.equal(JSON.parse(file.content.toString()).mcpServers.web.headers.Authorization, '${MCP_SECRET_KEY}');
  assert.throws(() => prepareMcp([server, server], ['cursor']), /duplicate/);
});
test('model discovery filters unsafe labels and uses the host effort order', () => {
  const rows = [
    {
      slug: 'model',
      visibility: 'list',
      display_name: 'token: hidden',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
    },
    { slug: 'hidden', visibility: 'hide' },
  ];
  assert.deepEqual(parseModels('codex', JSON.stringify({ models: rows }), { codex: ['high', 'medium'] }), [
    { id: 'model', name: undefined, efforts: ['high'] },
  ]);
});
test('Markdown tables ignore fenced and commented declarations', () => {
  const section = '## Required modules\n| Module | Version | Source |\n|---|---|---|\n| tools | 1 | repo |';
  assert.deepEqual(
    parseDeclaration(`~~~\n${section}\n~~~\n<!--\n${section}\n-->\n${section}\n## Other\n| a | b | c |`),
    [{ name: 'tools', version: '1', source: 'repo' }],
  );
});
