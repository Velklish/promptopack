import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { scratch, put } from '../../support/fixtures.mts';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyLayout,
  parseLayout,
  planLayout,
  readLayoutState,
  planSharedMcpLayout,
  stageSharedMcpLayout,
  readSharedMcpState,
  SharedMcpLayoutError,
} from 'promptopack';
import { directoryLink } from '../../../dist/layout/fs.js';
import { parse as parseToml } from 'smol-toml';
const fixtureRoot = (root: string, prefix: string) => mkdtempSync(path.join(root, prefix));
const text = (root: string, rel: string) => readFileSync(path.join(root, rel), 'utf8');
function example(t: TestContext) {
  const box = scratch(t);
  const directRoot = fixtureRoot(box, 'direct-');
  const config = { command: 'node', args: ['server.mts', '--stdio'] };
  const server = { name: 'example', definition: config, source: 'personal' };
  const direct = {
    root: directRoot,
    target: 'cursor' as const,
    skills: [],
    servers: [server],
    subagents: [],
    rules: [],
  };
  const inputRoot = fixtureRoot(box, 'inputs-');
  const skill = '---\nname: sample\ndescription: Example skill\n---\nUse the reference.\n';
  put(inputRoot, 'sample/SKILL.md', skill);
  put(inputRoot, 'sample/refs/example.md', 'Supporting file\n');
  put(inputRoot, 'shared/ref.md', 'Shared supporting file\n');
  const ruleOne = put(inputRoot, 'one.md', 'First rule\n');
  const ruleTwo = put(inputRoot, 'two.md', 'Second rule\n');
  const skills = [{ name: 'sample', dirAbs: path.join(inputRoot, 'sample') }];
  const subagents = [
    { name: 'checker', description: 'Checks changes', prompt: 'Read the diff.', tools: ['read'] },
  ];
  const classifier = { example: { source: 'manual', write: ['edit', 'edit'] } };
  const populated = {
    ...direct,
    skills,
    subagents,
    rules: [ruleTwo, ruleOne],
    sharedDirs: [{ srcAbs: path.join(inputRoot, 'shared') }],
    writeTools: classifier,
    servers: [
      { name: 'example', definition: { url: 'https://localhost/mcp', headers: { token: '${LAYOUT_TOKEN}' } } },
    ],
    env: { LAYOUT_TOKEN: 'text with "quotes"' },
  };
  return { box, directRoot, config, server, direct, inputRoot, skill, skills, populated, ruleOne, ruleTwo };
}
test('planning preserves content and ignores input serialization hooks', async (t) => {
  const { box, directRoot, config, server, direct } = example(t);
  const expectedFile = {
    path: '.cursor/mcp.json',
    content: JSON.stringify({ mcpServers: { example: config } }, null, 2) + '\n',
  };
  const local = planLayout(direct);
  await t.test('direct content plans the expected Cursor config in the explicit root', () => {
    assert.ok(local.root === directRoot && isDeepStrictEqual(local.files, [expectedFile]), String(local));
  });
  const other = planLayout({
    ...direct,
    root: fixtureRoot(box, 'other-'),
    servers: [{ ...server, source: 'another source' }],
  });
  await t.test('different roots and provenance yield byte-identical files', () => {
    assert.ok(isDeepStrictEqual(other.files, local.files));
  });
  let serializedInput = false;
  const customArgs = Object.assign([...config.args], {
    toJSON() {
      serializedInput = true;
      return ['changed'];
    },
  });
  const customPlan = planLayout({
    ...direct,
    servers: [{ ...server, definition: { ...config, args: customArgs } }],
  });
  await t.test('serializes only validated strings without calling input toJSON', () => {
    assert.ok(
      !serializedInput && isDeepStrictEqual(customPlan, local),
      String(JSON.stringify({ serializedInput, files: customPlan.files })),
    );
  });
  await t.test('refuses conflicting definitions', () =>
    assert.throws(
      () => parseLayout({ ...direct, servers: [server, { ...server, definition: { command: 'other' } }] }),
      { message: 'Duplicate server: example' },
    ),
  );
});
test('layout parsing validates paths, fields and argument lists', async (t) => {
  const { direct, server, config } = example(t);
  await t.test('rejects unknown input fields', () =>
    assert.throws(() => parseLayout({ ...direct, unknown: {} }), { message: 'Unknown layout field: unknown' }),
  );
  await t.test('requires an absolute root', () =>
    assert.throws(() => parseLayout({ ...direct, root: '.' }), {
      message: 'Expected an absolute workspace root',
    }),
  );
  await t.test('rejects unknown harness', () =>
    assert.throws(() => parseLayout({ ...direct, target: 'other' }), { message: 'Unsupported layout target' }),
  );
  await t.test('rejects missing rules', () =>
    assert.throws(() => parseLayout({ ...direct, rules: undefined }), { message: 'Expected an array: rules' }),
  );
  await t.test('requires a skill record', () =>
    assert.throws(() => parseLayout({ ...direct, skills: ['file'] }), { message: 'Expected an object: skill' }),
  );
  await t.test('requires a subagent record', () =>
    assert.throws(() => parseLayout({ ...direct, subagents: ['file'] }), {
      message: 'Expected an object: subagent',
    }),
  );
  await t.test('requires absolute rule sources', () =>
    assert.throws(() => parseLayout({ ...direct, rules: ['file'] }), {
      message: 'Expected an absolute rule file: file',
    }),
  );
  await t.test('refuses unknown metadata on a prepared server', () =>
    assert.throws(() => parseLayout({ ...direct, servers: [{ ...server, activate: {} }] }), {
      message: 'Unknown server field: activate',
    }),
  );
  await t.test('refuses unknown metadata inside MCP config', () =>
    assert.throws(
      () => parseLayout({ ...direct, servers: [{ ...server, definition: { ...config, execute: [] } }] }),
      { message: 'Unknown definition field: execute' },
    ),
  );
  await t.test('refuses invalid stdio arguments', () =>
    assert.throws(
      () => parseLayout({ ...direct, servers: [{ ...server, definition: { ...config, args: [false] } }] }),
      { message: 'Expected string arguments for example' },
    ),
  );
  await t.test('refuses a hole in stdio arguments', () =>
    assert.throws(
      () => parseLayout({ ...direct, servers: [{ ...server, definition: { ...config, args: new Array(1) } }] }),
      { message: 'Expected string arguments for example' },
    ),
  );
});
async function install(t: TestContext) {
  const data = example(t);
  const { directRoot, populated } = data;
  const foreignManifest = 'Another delivery owns this state.\n';
  put(directRoot, '.other/manifest.json', foreignManifest);
  const mcpPath = put(
    directRoot,
    '.cursor/mcp.json',
    '{"callback":{"command":"keep"},"mcpServers":{"foreign":{"command":"keep"}}}',
  );
  const previousInode = lstatSync(mcpPath, { bigint: true }).ino;
  const fullPlan = planLayout(populated);
  const result = await applyLayout(fullPlan);
  return { ...data, foreignManifest, mcpPath, previousInode, fullPlan, result };
}
test('applying a populated layout preserves user settings and repeats cleanly', async (t) => {
  const {
    directRoot,
    populated,
    foreignManifest,
    mcpPath,
    previousInode,
    fullPlan,
    result,
    skill,
    ruleOne,
    ruleTwo,
  } = await install(t);
  const paths = fullPlan.files.map((file) => file.path);
  if (process.platform !== 'win32')
    await t.test('MCP merge atomically replaces the old inode with an owner-only file', () => {
      assert.ok(
        (lstatSync(mcpPath).mode & 0o777) === 0o600 &&
          lstatSync(mcpPath, { bigint: true }).ino !== previousInode,
      );
    });
  await t.test('planned skills include private and shared supporting files', () => {
    assert.ok(
      ['sample/SKILL.md', 'sample/refs/example.md', '_shared/ref.md'].every((rel) =>
        paths.includes(`.cursor/skills/${rel}`),
      ) && text(directRoot, '.cursor/skills/sample/SKILL.md') === skill,
    );
  });
  await t.test('canonical subagent and ordered rules are delivered', () => {
    assert.ok(
      text(directRoot, '.cursor/agents/checker.md').includes('readonly: true') &&
        isDeepStrictEqual(fullPlan.rules, [ruleTwo, ruleOne]) &&
        text(directRoot, '.agents/rules/cursor/0001.md') === 'Second rule\n' &&
        text(directRoot, '.agents/rules/cursor/0002.md') === 'First rule\n',
    );
  });
  await t.test('explicit environment values and write tools do not alter foreign config', () => {
    assert.ok(
      JSON.parse(text(directRoot, '.cursor/mcp.json')).mcpServers.example.headers.token ===
        populated.env.LAYOUT_TOKEN &&
        JSON.parse(text(directRoot, '.cursor/mcp.json')).callback.command === 'keep' &&
        isDeepStrictEqual(fullPlan.writeTools, [{ server: 'example', tool: 'edit' }]),
    );
  });
  await t.test('direct runtime neither reads nor replaces the foreign manifest', () => {
    assert.ok(text(directRoot, '.other/manifest.json') === foreignManifest);
  });
  const repeated = await applyLayout(planLayout(populated), result.state);
  await t.test('repeated apply preserves output and ownership', () => {
    assert.ok(
      isDeepStrictEqual(repeated.state, result.state) &&
        !repeated.written.length &&
        !repeated.updated.length &&
        !repeated.removed.length,
    );
  });
});
test('retirement checks ownership before removing files', async (t) => {
  const { box, directRoot, direct, foreignManifest, result, skills, skill } = await install(t);
  const conflictRoot = fixtureRoot(box, 'conflict-');
  put(conflictRoot, '.cursor/skills/sample/SKILL.md', skill);
  await t.test('another delivery cannot claim identical managed files', () =>
    assert.rejects(
      applyLayout(planLayout({ ...direct, root: conflictRoot, skills, servers: [] })),
      /Output conflict: .cursor\/skills/,
    ),
  );
  await t.test('conflict leaves all outputs untouched', () => {
    assert.ok(!existsSync(path.join(conflictRoot, '.cursor/skills/sample/refs')));
  });
  put(directRoot, '.cursor/skills/foreign/SKILL.md', 'Foreign skill\n');
  const ownedSkill = '.cursor/skills/sample/SKILL.md';
  put(directRoot, ownedSkill, 'Manual edit\n');
  await t.test('prune refuses to remove an edited owned output', () =>
    assert.rejects(applyLayout(planLayout({ ...direct, servers: [] }), result.state), /edited output/),
  );
  put(directRoot, ownedSkill, skill);
  const dropped = await applyLayout(planLayout({ ...direct, servers: [] }), result.state);
  const leftover = JSON.parse(text(directRoot, '.cursor/mcp.json'));
  await t.test('prune removes only this delivery and leaves the foreign manifest, files, and config', () => {
    assert.ok(
      dropped.removed.includes(ownedSkill) &&
        !existsSync(path.join(directRoot, ownedSkill)) &&
        text(directRoot, '.cursor/skills/foreign/SKILL.md') === 'Foreign skill\n' &&
        leftover.callback.command === 'keep' &&
        leftover.mcpServers.foreign.command === 'keep' &&
        !leftover.mcpServers.example &&
        text(directRoot, '.other/manifest.json') === foreignManifest,
    );
  });
  await t.test('an unrelated path cannot be claimed by a persisted ownership record', () =>
    assert.rejects(
      applyLayout(planLayout({ ...direct, servers: [] }), {
        files: { '.other/manifest.json': '0'.repeat(64) },
      }),
      /Invalid ownership path/,
    ),
  );
  await t.test('invalid ownership hashes cannot authorize output changes', () =>
    assert.rejects(
      applyLayout(planLayout({ ...direct, servers: [] }), { files: { [ownedSkill]: 'not a hash' } }),
      /Invalid ownership hash/,
    ),
  );
});
test('MCP substitution keeps identities stable and refuses conflicting writes', async (t) => {
  const { box, direct, server } = example(t);
  const identityRoot = fixtureRoot(box, 'identity-');
  const literalName = '${SERVER}';
  const identityPlan = planLayout({
    ...direct,
    root: identityRoot,
    servers: [server, { name: literalName, definition: { command: 'node', args: ['${SERVER}'] } }],
    env: { SERVER: server.name },
    writeTools: {
      [literalName]: { source: 'explicit', write: ['change'] },
      example: { source: 'explicit', write: [] },
    },
  });
  await applyLayout(identityPlan);
  const identityServers = JSON.parse(text(identityRoot, '.cursor/mcp.json')).mcpServers;
  await t.test('environment expansion preserves server names and classification identities', () => {
    assert.ok(
      Object.keys(identityServers).join() === `example,${literalName}` &&
        identityServers[literalName].args[0] === 'example' &&
        identityPlan.writeTools?.[0].server === literalName &&
        !identityPlan.requiredVars?.length,
    );
  });
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const secured = path.join(identityRoot, '.cursor/mcp.json');
    const before = readFileSync(secured);
    await t.test('a separate apply cannot adopt existing server keys by matching text', () =>
      assert.rejects(applyLayout(identityPlan), /MCP server conflict/),
    );
    const rollbackRoot = fixtureRoot(box, 'write-refusal-');
    const directory = path.join(rollbackRoot, '.cursor');
    put(rollbackRoot, '.cursor/mcp.json', '{"keep":true}\n');
    chmodSync(directory, 0o555);
    try {
      await t.test('atomic MCP update refuses when the replacement cannot be staged', () =>
        assert.rejects(applyLayout(planLayout({ ...direct, root: rollbackRoot })), /EACCES|EPERM/),
      );
      await t.test('refused replacement leaves the original bytes intact', () => {
        assert.ok(
          text(rollbackRoot, '.cursor/mcp.json') === '{"keep":true}\n' && readFileSync(secured).equals(before),
        );
      });
    } finally {
      chmodSync(directory, 0o755);
    }
  }
});
test('unsupported server definitions fail before publication', async (t) => {
  const { box, direct } = example(t);
  await t.test('OpenCode refuses an unsupported authorization field instead of dropping it', () =>
    assert.throws(
      () =>
        parseLayout({
          ...direct,
          target: 'opencode',
          servers: [
            {
              name: 'remote',
              definition: { url: 'https://localhost/mcp', http_headers_helper: 'local-helper' },
            },
          ],
        }),
      { message: 'Unsupported opencode MCP configuration: remote: unsupported fields http_headers_helper' },
    ),
  );
  await t.test('Codex refuses an unresolved placeholder it would serialize literally', () =>
    assert.throws(
      () =>
        parseLayout({
          ...direct,
          target: 'codex',
          servers: [{ name: 'stdio', definition: { command: 'node', args: ['${UNDEFINED_ARG}'] } }],
        }),
      { message: 'Unsupported codex MCP configuration: stdio: unresolved placeholder in args' },
    ),
  );
  const rejectedRoot = fixtureRoot(box, 'invalid-server-');
  for (const [target, field] of [
    ['cursor', 'command'],
    ['claude', 'url'],
  ]) {
    for (const [kind, value] of [
      ['empty', ''],
      ['blank', ' \t '],
    ]) {
      await t.test(`${target} refuses a ${kind} ${field} after substitution`, () =>
        assert.throws(
          () =>
            parseLayout({
              ...direct,
              root: rejectedRoot,
              target,
              env: { TRANSPORT: value },
              servers: [{ name: 'example', definition: { [field]: '${TRANSPORT}' } }],
            }),
          { message: 'Expected exactly one of command or url for example' },
        ),
      );
    }
  }
  await t.test('unrepresentable definitions do not create config files', () => {
    assert.ok(['.cursor', '.mcp.json', '.codex'].every((rel) => !existsSync(path.join(rejectedRoot, rel))));
  });
});
test('Codex expands authorization helpers and preserves literal keys', async (t) => {
  const { box, direct } = example(t);
  const rejectedRoot = fixtureRoot(box, 'rejected-');
  const helper = {
    name: 'private-service',
    definition: { url: 'https://localhost/mcp', http_headers_helper: '${HELPER}' },
  };
  await t.test('Codex refuses an unresolved authorization helper', () =>
    assert.throws(() => parseLayout({ ...direct, root: rejectedRoot, target: 'codex', servers: [helper] }), {
      message:
        'Unsupported codex MCP configuration: private-service: unresolved placeholder in http_headers_helper',
    }),
  );
  const helperRoot = fixtureRoot(box, 'valid-helper-');
  const helperCommand = 'local-helper --header';
  await applyLayout(
    planLayout({
      ...direct,
      root: helperRoot,
      target: 'codex',
      servers: [helper],
      env: { HELPER: helperCommand },
    }),
  );
  const nativeHelper = JSON.parse(
    JSON.stringify(parseToml(text(helperRoot, '.codex/config.toml'))),
  ).mcp_servers;
  await t.test('Codex renders a helper supplied through env without loss', () => {
    assert.ok(nativeHelper['private-service'].http_headers_helper === helperCommand);
  });
  const keyRoot = fixtureRoot(box, 'literal-keys-');
  const keyPlan = planLayout({
    ...direct,
    root: keyRoot,
    env: { HEADER_KEY: 'ignored' },
    servers: [
      {
        name: 'remote',
        definition: { url: 'https://localhost/mcp', headers: { '${HEADER_KEY}': '${ACTUAL_VALUE}' } },
      },
      { name: 'local', definition: { command: 'node', env: { '${ENV_KEY}': 'literal' } } },
    ],
  });
  await applyLayout(keyPlan);
  const keyedServers = JSON.parse(text(keyRoot, '.cursor/mcp.json')).mcpServers;
  await t.test('only string values contribute to requiredVars, not literal header or environment keys', () => {
    assert.ok(
      isDeepStrictEqual(keyPlan.requiredVars, ['ACTUAL_VALUE']) &&
        keyedServers.remote.headers['${HEADER_KEY}'] === '${ACTUAL_VALUE}' &&
        keyedServers.local.env['${ENV_KEY}'] === 'literal',
    );
  });
});
test('missing configurations stay absent during removal', async (t) => {
  const { box, direct } = example(t);
  for (const [target, config] of [
    ['cursor', '.cursor/mcp.json'],
    ['claude', '.mcp.json'],
    ['opencode', 'opencode.json'],
  ] as const) {
    const root = fixtureRoot(box, `${target}-missing-`);
    const installed = await applyLayout(planLayout({ ...direct, root, target }));
    rmSync(path.join(root, config));
    const retired = await applyLayout(planLayout({ ...direct, root, target, servers: [] }), installed.state);
    await t.test(`${target}: removal does not recreate an already missing MCP file`, () => {
      assert.ok(
        !existsSync(path.join(root, config)) &&
          !retired.written.length &&
          !retired.updated.length &&
          !Object.keys(retired.state.serverKeys ?? {}).length &&
          !retired.state.createdMcp?.length,
      );
    });
  }
});
test('invalid resource selections fail before applying', async (t) => {
  const { populated, skills } = example(t);
  await t.test('rejects an escaping source namespace', () =>
    assert.throws(() => parseLayout({ ...populated, skills: [{ ...skills[0], name: '../escape' }] }), {
      message: 'Expected a safe skill name: ../escape',
    }),
  );
  await t.test('rejects case-folded namespace collisions', () =>
    assert.throws(() => parseLayout({ ...populated, skills: [...skills, { ...skills[0], name: 'SAMPLE' }] }), {
      message: 'Duplicate skill: SAMPLE',
    }),
  );
  await t.test('rejects incomplete write-tool metadata', () =>
    assert.throws(() => parseLayout({ ...populated, writeTools: {} }), {
      message: 'Expected an object: write tools for example',
    }),
  );
});
test('publication refuses stale sources and linked paths', async (t) => {
  const { box, populated, inputRoot } = example(t);
  const staleRoot = fixtureRoot(box, 'stale-');
  const stale = planLayout({ ...populated, root: staleRoot, rules: [] });
  put(inputRoot, 'sample/refs/example.md', 'Changed after planning\n');
  await t.test('changed source prevents all writes', () => assert.rejects(applyLayout(stale), /Stale source/));
  await t.test('stale source leaves output untouched', () => {
    assert.ok(!existsSync(path.join(staleRoot, '.cursor')));
  });
  const escape = fixtureRoot(box, 'escape-');
  directoryLink(escape, path.join(staleRoot, '.cursor'));
  await t.test('linked destination outside root is refused', () =>
    assert.rejects(
      applyLayout(planLayout({ ...populated, root: staleRoot, rules: [] })),
      /Refusing linked output/,
    ),
  );
  await t.test('linked output target stays untouched', () => {
    assert.ok(!existsSync(path.join(escape, 'mcp.json')));
  });
  const sourceLink = path.join(inputRoot, 'sample/escape');
  directoryLink(escape, sourceLink);
  let sourceEscape: string | undefined;
  try {
    planLayout(populated);
  } catch (error) {
    assert.ok(error instanceof Error);
    sourceEscape = error.message;
  }
  await t.test('linked supporting source is not dereferenced', () => {
    assert.ok(/expected a regular supporting file/.test(sourceEscape ?? ''), String(sourceEscape));
  });
  rmSync(sourceLink, { recursive: true, force: true });
  put(inputRoot, 'sample/refs/example.md', 'Supporting file\n');
});
for (const [target, configPath, agentExt] of [
  ['cursor', '.cursor/mcp.json', 'md'],
  ['claude', '.mcp.json', 'md'],
  ['codex', '.codex/config.toml', 'toml'],
  ['opencode', 'opencode.json', 'md'],
] as const) {
  test(`${target} installs, repeats and retires a complete selection`, async (t) => {
    const { box, populated, direct, skill } = example(t);
    const root = fixtureRoot(box, `${target}-`);
    const selected = planLayout({ ...populated, root, target });
    const applied = await applyLayout(selected);
    const repeat = await applyLayout(planLayout({ ...populated, root, target }), applied.state);
    const configText = text(root, configPath);
    const doc = target === 'codex' ? parseToml(configText) : JSON.parse(configText);
    const native =
      target === 'codex'
        ? doc.mcp_servers.example
        : target === 'opencode'
          ? doc.mcp.servers.example
          : doc.mcpServers.example;
    const headers = target === 'codex' ? native.http_headers : native.headers;
    await t.test(`${target}: native MCP has the selected endpoint and authorization`, () => {
      assert.ok(
        native.url === populated.servers[0].definition.url &&
          headers.token === populated.env.LAYOUT_TOKEN &&
          (process.platform === 'win32' || (lstatSync(path.join(root, configPath)).mode & 0o777) === 0o600),
      );
    });
    await t.test(`${target}: repeat preserves skill, supporting files, rules and subagent`, () => {
      assert.ok(
        !repeat.written.length &&
          !repeat.updated.length &&
          !repeat.removed.length &&
          isDeepStrictEqual(repeat.state, applied.state) &&
          text(root, `.${target}/skills/sample/SKILL.md`) === skill &&
          text(root, `.${target}/skills/sample/refs/example.md`) === 'Supporting file\n' &&
          text(root, `.${target}/skills/_shared/ref.md`) === 'Shared supporting file\n' &&
          text(root, `.agents/rules/${target}/0001.md`) === 'Second rule\n' &&
          text(root, `.agents/rules/${target}/0002.md`) === 'First rule\n' &&
          text(root, `.${target}/agents/checker.${agentExt}`).includes('Read the diff.'),
      );
    });
    const empty = planLayout({ ...direct, root, target, servers: [] });
    const removed = await applyLayout(empty, applied.state);
    await t.test(`${target}: an empty apply removes the owned MCP output`, () => {
      assert.ok(removed.removed.includes(configPath) && !existsSync(path.join(root, configPath)));
    });
  });
}
test('shared MCP validates its receipt and input independently of native layouts', async (t) => {
  const root = scratch(t),
    servers = [
      { name: 'literal', placeholders: 'literal' as const, definition: { env: { value: '${LOCAL}' } } },
      { name: 'resolved', definition: { headers: { value: '${LOCAL}' } } },
    ];
  const receipt = { version: 1, target: 'shared-mcp', created: false, serverKeys: {} };
  const invalid = (error: unknown) =>
    error instanceof SharedMcpLayoutError &&
    error.diagnostic.path === '.mcp.json' &&
    error.diagnostic.code === 'invalid-ownership';
  for (const value of [
    null,
    {},
    { ...receipt, version: 2 },
    { ...receipt, created: 1 },
    { ...receipt, additional: true },
    { ...receipt, serverKeys: { example: 'A'.repeat(64) } },
    { ...receipt, serverKeys: [] },
    { ...receipt, target: 'claude' },
  ]) {
    assert.throws(() => readSharedMcpState(value), invalid);
  }
  assert.throws(() => readLayoutState(receipt), TypeError);
  const input = { root, servers, env: { LOCAL: 'private-value' }, mcp: { compatibility: 'report' as const } };
  for (const extra of [
    { target: 'claude' },
    { mcp: { mode: 'replace' } },
    { mcp: { unowned: 'adopt-identical' } },
    { env: { LOCAL: 5 } },
  ]) {
    assert.throws(
      () => planSharedMcpLayout({ ...input, ...extra } as typeof input),
      (error) =>
        error instanceof SharedMcpLayoutError && !JSON.stringify(error.diagnostic).includes('private-value'),
    );
  }
  const plan = planSharedMcpLayout(input);
  await assert.rejects(stageSharedMcpLayout({ ...plan }, { kind: 'empty' }), SharedMcpLayoutError);
  input.env.LOCAL = 'new-value';
  const changes = await stageSharedMcpLayout(plan, { kind: 'empty' });
  assert.deepEqual(JSON.parse(changes.writes[0].content.toString()), {
    mcpServers: {
      literal: { env: { value: '${LOCAL}' } },
      resolved: { headers: { value: 'private-value' } },
    },
  });
  assert.deepEqual(changes.diagnostics, []);
});
