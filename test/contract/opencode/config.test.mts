import type { TestContext } from 'node:test';
import { renderOpencodeConfig } from '../../../dist/layout/adapters/opencode/config.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const servers = {
  remote: {
    type: 'http',
    url: 'http://example.test/mcp',
    headers: { api_key: 'lit' },
    tool_timeout_sec: 180,
  },
  local: {
    type: 'stdio',
    command: 'python3',
    args: ['a.py'],
    env: { HOME_DIR: '/tmp' },
    tool_timeout_sec: 180,
  },
  odd: { type: 'http', url: 'http://example.test/mcp', unsupported: true },
  broken: { type: 'http' },
};
const full = renderOpencodeConfig(servers);
const doc = JSON.parse(full.text);
test('remote endpoint and headers', () => {
  assert.ok(
    doc.mcp.servers.remote.type === 'remote' &&
      doc.mcp.servers.remote.url === 'http://example.test/mcp' &&
      doc.mcp.servers.remote.headers.api_key === 'lit',
  );
});
test('local command and environment', () => {
  assert.ok(
    JSON.stringify(doc.mcp.servers.local.command) === JSON.stringify(['python3', 'a.py']) &&
      doc.mcp.servers.local.type === 'local' &&
      doc.mcp.servers.local.environment.HOME_DIR === '/tmp',
  );
});
test('skipped transports and dropped fields', () => {
  assert.ok(
    full.skipped.includes('broken') &&
      !('broken' in doc.mcp.servers) &&
      JSON.stringify(full.dropped) === JSON.stringify([{ name: 'odd', keys: ['unsupported'] }]),
  );
});
test('seconds to milliseconds for both transports', () => {
  assert.ok(
    doc.mcp.servers.remote.timeout?.execution === 180000 &&
      doc.mcp.servers.local.timeout?.execution === 180000 &&
      !('timeout' in doc.mcp.servers.odd) &&
      full.invalidTimeouts.length === 0,
  );
});
test('schema URI', () => {
  assert.ok(doc.$schema === 'https://opencode.ai/config.json');
});
const timeouts: [string, unknown, number?][] = [
  ['minimum', 0.001, 1],
  ['fraction', 1.001, 1001],
  ['aboveInt32', 2147483.648, 2147483648],
  ['nearSafeLimit', 9007199254740, 9007199254740000],
  ['pastSafeLimit', 9007199254741],
  ['unsafe', 9007199254740.992],
  ['overflow', Number.MAX_VALUE],
  ['subMs', 0.0005],
  ['fractionalMs', 1.0001],
  ['string', '180'],
  ['null', null],
  ['zero', 0],
  ['negative', -1],
  ['nan', NaN],
  ['infinity', Infinity],
];
for (const [name, seconds, expected] of timeouts) {
  const rendered = renderOpencodeConfig({ [name]: { command: 'probe', tool_timeout_sec: seconds } });
  const entry = JSON.parse(rendered.text).mcp.servers[name];
  test(`OpenCode timeout: ${name}`, () => {
    assert.ok(
      entry.type === 'local' &&
        rendered.dropped.length === 0 &&
        (expected === undefined
          ? !('timeout' in entry) &&
            rendered.invalidTimeouts.length === 1 &&
            rendered.invalidTimeouts[0] === name
          : entry.timeout?.execution === expected && rendered.invalidTimeouts.length === 0),
      rendered.text,
    );
  });
}
const proj = renderOpencodeConfig(
  {
    h: {
      type: 'http',
      url: 'https://${HOST}:${PORT}/mcp/${HOST}',
      headers: {
        t: '${EXAMPLE_TOKEN}',
        half: 'a${X}b',
        Authorization: 'Bearer ${TOKEN}',
        repeated: '${A}${A}/${B}',
      },
    },
    e: {
      type: 'stdio',
      command: '${BIN_DIR}/${NODE}',
      args: ['x', 'a${Y}b', '${A}${B}${A}'],
      env: {
        SAME: '${SAME}',
        OTHER: '${DIFFERENT}',
        COMPOSITE: '${ROOT}/a/${ROOT}:${OTHER}',
        lower: '${lower_2}',
      },
    },
  },
  { expandEnv: false },
);
const pdoc = JSON.parse(proj.text);
test('whole header placeholder', () => {
  assert.ok(pdoc.mcp.servers.h.headers.t === '{env:EXAMPLE_TOKEN}');
});
test('whole environment placeholder under another name', () => {
  assert.ok(
    pdoc.mcp.servers.e.environment.SAME === '{env:SAME}' &&
      pdoc.mcp.servers.e.environment.OTHER === '{env:DIFFERENT}',
  );
});
test('Bearer token', () => {
  assert.ok(pdoc.mcp.servers.h.headers.Authorization === 'Bearer {env:TOKEN}' && proj.unresolved.length === 0);
});
test('adjacent and repeated headers', () => {
  assert.ok(
    pdoc.mcp.servers.h.headers.half === 'a{env:X}b' &&
      pdoc.mcp.servers.h.headers.repeated === '{env:A}{env:A}/{env:B}',
  );
});
test('repeated URL variables', () => {
  assert.ok(pdoc.mcp.servers.h.url === 'https://{env:HOST}:{env:PORT}/mcp/{env:HOST}');
});
test('command and argument variables', () => {
  assert.ok(
    JSON.stringify(pdoc.mcp.servers.e.command) ===
      JSON.stringify(['{env:BIN_DIR}/{env:NODE}', 'x', 'a{env:Y}b', '{env:A}{env:B}{env:A}']),
  );
});
test('environment variables and lowercase names', () => {
  assert.ok(
    pdoc.mcp.servers.e.environment.COMPOSITE === '{env:ROOT}/a/{env:ROOT}:{env:OTHER}' &&
      pdoc.mcp.servers.e.environment.lower === '{env:lower_2}',
  );
});
const invalid = renderOpencodeConfig(
  {
    h: {
      url: 'https://${HOST}/${HOST:-default}',
      tool_timeout_sec: 'private-value',
      headers: { bad: '${9BAD} ${BAD-NAME} ${}', mixed: '${OK}/${BAD:-x}', unclosed: '${OPEN' },
    },
    e: { command: '${NODE:-node}', args: ['literal', '${ARG?error}'], env: { BAD: '${env:TOKEN}' } },
  },
  { expandEnv: false },
);
const idoc = JSON.parse(invalid.text);
test('malformed placeholders preserved and valid neighbors translated', () => {
  assert.ok(
    idoc.mcp.servers.h.url === 'https://{env:HOST}/${HOST:-default}' &&
      idoc.mcp.servers.h.headers.bad === '${9BAD} ${BAD-NAME} ${}' &&
      idoc.mcp.servers.h.headers.mixed === '{env:OK}/${BAD:-x}' &&
      idoc.mcp.servers.h.headers.unclosed === '${OPEN' &&
      idoc.mcp.servers.e.command[0] === '${NODE:-node}' &&
      idoc.mcp.servers.e.command[2] === '${ARG?error}' &&
      idoc.mcp.servers.e.environment.BAD === '${env:TOKEN}',
  );
});
test('all invalid fields reported without their values', () => {
  assert.ok(
    JSON.stringify(invalid.unresolved.map(({ name, where }) => [name, where])) ===
      JSON.stringify([
        ['h', 'url'],
        ['h', 'headers.bad'],
        ['h', 'headers.mixed'],
        ['h', 'headers.unclosed'],
        ['e', 'command'],
        ['e', 'args[1]'],
        ['e', 'env.BAD'],
      ]) && invalid.unresolved.every((u) => u.why === 'unsupported placeholder syntax'),
  );
});
test('invalid timeout coexists with placeholder diagnostics', () => {
  assert.ok(
    invalid.invalidTimeouts.length === 1 &&
      invalid.invalidTimeouts[0] === 'h' &&
      !('timeout' in idoc.mcp.servers.h) &&
      !invalid.text.includes('private-value'),
  );
});
const unchangedServers = {
  h: {
    url: 'https://example.test/mcp',
    headers: {
      literal: 'plain',
      native: 'Bearer {env:TOKEN}',
      special: 'quotes " slash \\ newline\n',
      number: 42,
    },
  },
  e: {
    command: 'node',
    args: ['literal', '$SHELL', '{env:NATIVE}'],
    env: { literal: 'x', native: '{env:NATIVE}' },
  },
};
test('literal and native placeholders', () => {
  assert.ok(
    renderOpencodeConfig(unchangedServers, { expandEnv: false }).text ===
      renderOpencodeConfig(unchangedServers).text &&
      renderOpencodeConfig(unchangedServers, { expandEnv: false }).unresolved.length === 0,
  );
});
const expanded = renderOpencodeConfig({
  h: { url: 'https://${HOST}/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } },
  e: { command: '${NODE}', args: ['${A}/${B}'], env: { BAD: '${X:-fallback}' } },
});
test('already expanded mode', () => {
  assert.ok(
    JSON.parse(expanded.text).mcp.servers.h.headers.Authorization === 'Bearer ${TOKEN}' &&
      JSON.parse(expanded.text).mcp.servers.h.url === 'https://${HOST}/mcp' &&
      JSON.stringify(JSON.parse(expanded.text).mcp.servers.e.command) ===
        JSON.stringify(['${NODE}', '${A}/${B}']) &&
      JSON.parse(expanded.text).mcp.servers.e.environment.BAD === '${X:-fallback}' &&
      expanded.unresolved.length === 0,
  );
});
import { Ajv2020 } from 'ajv/dist/2020.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { planLayout } from '../../../dist/layout/plan.js';
import { parse as yaml } from 'yaml';
import { input, scratch } from '../../support/fixtures.mts';
const pinned = new URL('../../support/opencode-v2.0.20/', import.meta.url);
const AUDIT_SCHEMA_SHA256 = 'e0e44be6daf94879e0ba25691dbe3581f3516dbf98912b9b7088587307fbbd84';
function validatePinnedSchema(t: TestContext) {
  const { assets } = JSON.parse(readFileSync(new URL('sources.json', pinned), 'utf8'));
  for (const file of ['positive-int.ts', 'mcp-timeout.ts', 'mcp-local.ts', 'mcp-remote.ts', 'mcp-info.ts']) {
    const bytes = readFileSync(new URL(file, pinned));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), assets[file].fixtureSha256, file);
  }
  const schemaBytes = readFileSync(new URL('opencode-config.schema.json', pinned));
  assert.equal(createHash('sha256').update(schemaBytes).digest('hex'), AUDIT_SCHEMA_SHA256);
  const schemaDocument = JSON.parse(schemaBytes.toString('utf8'));
  const validateMcp = new Ajv2020({ strict: false, allErrors: true }).compile({
    $id: schemaDocument.$id,
    $defs: schemaDocument.$defs,
    ...schemaDocument.properties.mcp,
  });
  const errors = (value: unknown) =>
    validateMcp(value)
      ? ''
      : validateMcp
          .errors!.map((error) => `${error.instancePath} ${error.keyword} ${error.message}`)
          .join('; ');
  const plan = planLayout(
    input(scratch(t), 'opencode', {
      servers: [
        {
          name: 'local-tool',
          definition: { command: 'node', args: ['server.mts'], env: { TOKEN: '1' }, tool_timeout_sec: 1.5 },
        },
        {
          name: 'remote-tool',
          definition: {
            url: 'https://example.test/mcp',
            headers: { Authorization: 'Bearer' },
            tool_timeout_sec: 2,
          },
        },
      ],
    }),
  );
  return { errors, plan };
}

test('OpenCode 2.0.20 audit schema accepts the plan document and remote oauth false', (t) => {
  const { errors, plan } = validatePinnedSchema(t);
  const doc = JSON.parse(plan.files.find((file) => file.path === 'opencode.json')!.content.toString());
  assert.deepEqual(doc, {
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      servers: {
        'local-tool': {
          type: 'local',
          command: ['node', 'server.mts'],
          environment: { TOKEN: '1' },
          timeout: { execution: 1500 },
        },
        'remote-tool': {
          type: 'remote',
          url: 'https://example.test/mcp',
          headers: { Authorization: 'Bearer' },
          timeout: { execution: 2000 },
        },
      },
    },
  });
  assert.equal(errors(doc.mcp), '');
  const remote = {
    type: 'remote',
    url: 'https://docs.example/mcp',
    oauth: false,
    headers: { api_key: 'k' },
    timeout: { execution: 1500 },
  };
  assert.equal(errors({ servers: { docs: remote } }), '');
  assert.equal(remote.oauth, false);
  assert.equal(errors({}), '');
  assert.match(errors({ docs: remote }), /\/docs\/timeout type must be integer/);
  assert.match(
    errors({ servers: { docs: { ...remote, timeout: { execution: 0 } } } }),
    /exclusiveMinimum must be > 0/,
  );
  assert.deepEqual(
    renderOpencodeConfig({
      'ah-pb-fixture': { command: 'node', args: ['server.mts'], tool_timeout_sec: 1.5, oauth: false },
    }).dropped,
    [{ name: 'ah-pb-fixture', keys: ['oauth'] }],
  );
});
test('OpenCode: deny by default with read exceptions only on read-only agents', (t) => {
  for (const tools of [
    ['read', 'grep'],
    ['read', 'edit'],
  ]) {
    const [file] = planLayout(
      input(scratch(t), 'opencode', {
        subagents: [{ name: 'reader', description: 'first: next', prompt: 'Body', tools }],
      }),
    ).files;
    const fm = yaml(file.content.toString().split('---')[1]);
    assert.equal(fm.mode, 'subagent');
    assert.equal(fm.description, 'first: next');
    if (tools.some((tool) => tool === 'edit')) assert.equal(fm.permissions, undefined);
    else
      assert.deepEqual(
        fm.permissions.map((v: { action: string; resource: string; effect: string }) => [
          v.action,
          v.resource,
          v.effect,
        ]),
        [
          ['*', '*', 'deny'],
          ['read', '*', 'allow'],
          ['grep', '*', 'allow'],
          ['read', '*.env', 'ask'],
          ['read', '*.env.*', 'ask'],
          ['read', '*.env.example', 'allow'],
        ],
      );
  }
});
