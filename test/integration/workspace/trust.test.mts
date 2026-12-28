import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  grantCodexTrust,
  grantGrokTrust,
  parseCodexMcpConfig,
  readCodexUserMcp,
  readJsonUserMcp,
  canAppendCodexMcpTable,
  startupDiagnostics,
} from 'promptopack';
import { confirmedCodexCopy, rebindCodexReceipt } from '../../../dist/trust/codex-skills.js';
import { put, scratch } from '../../support/fixtures.mts';

for (const form of ['inline', 'section', 'missing'])
  test(`Codex trust preserves unrelated TOML and backs up ${form} settings`, (t) => {
    const root = realpathSync(scratch(t));
    const env = { HOME: scratch(t) };
    const key = JSON.stringify(root);
    const toml =
      'title = "kept" # comment\n' +
      (form === 'section'
        ? `[projects.${key}]\nmodel = "a"\ntrust_level = "untrusted"\n`
        : form === 'inline'
          ? `projects = { ${key} = { model = "a" } }\n`
          : '') +
      '[mcp_servers.reader]\ncommand = "test"\n';
    const file = put(env.HOME, '.codex/config.toml', toml);
    const result = grantCodexTrust(root, { env });
    assert.equal(result.status, 'applied');
    assert.equal(readFileSync(result.backup!, 'utf8'), toml);
    const updated = readFileSync(file, 'utf8');
    assert.match(updated, /# comment/);
    const entry = (parseCodexMcpConfig(updated).projects as Record<string, Record<string, unknown>>)[root];
    assert.equal(entry.trust_level, 'trusted');
    if (form !== 'missing') assert.equal(entry.model, 'a');
    assert.equal((readCodexUserMcp(file, 'reader').entry as { command: string }).command, 'test');
    assert.equal(grantCodexTrust(root, { env }).status, 'already');
    assert.deepEqual(startupDiagnostics('codex', root, [], env), []);
  });
test('trust refuses symlink settings and detects concurrent writes', (t) => {
  const root = scratch(t),
    env = { HOME: scratch(t) };
  const file = put(env.HOME, '.codex/config.toml', '');
  assert.throws(
    () =>
      grantCodexTrust(root, {
        env,
        beforeRename() {
          writeFileSync(file, 'other=true');
        },
      }),
    /External edit/,
  );
  assert.equal(readFileSync(file, 'utf8'), 'other=true');
  const home = scratch(t);
  symlinkSync(file, path.join(home, 'config.toml'));
  assert.throws(() => grantCodexTrust(root, { env: { CODEX_HOME: home } }), /regular/);
});
test('Grok requires a real postcondition, not just a successful command', (t) => {
  const root = realpathSync(scratch(t)),
    home = scratch(t),
    env = { PATH: path.join(home, 'bin'), HOME: home };
  const bin = put(home, 'bin/grok', '#!/bin/sh\nexit 0\n');
  chmodSync(bin, 0o755);
  assert.equal(grantGrokTrust(root, { env }).status, 'unsupported');
  put(home, '.grok/trusted_folders.toml', `[folders.${JSON.stringify(root)}]\ntrusted=true\n`);
  assert.equal(grantGrokTrust(root, { env }).status, 'already');
  assert.equal(existsSync(path.join(home, '.codex')), false);
});
test('user MCP rejects malformed documents and table collisions', (t) => {
  const file = put(scratch(t), 'config.json', '{"mcpServers": []}');
  assert.throws(() => readJsonUserMcp(file), /mcpServers/);
  assert.throws(() => parseCodexMcpConfig('mcp_servers = 1'), /mcp_servers/);
  assert.equal(canAppendCodexMcpTable('[mcp_servers.reader]', 'reader'), false);
  assert.equal(canAppendCodexMcpTable('[mcp_servers.reader]', 'other'), true);
});
test('copy evidence binds both physical directories and the complete skill tree', (t) => {
  const root = scratch(t),
    a = path.join(root, 'origin'),
    b = path.join(root, 'installed'),
    receipt = path.join(root, 'receipt.json');
  for (const dir of [a, b]) put(dir, 'SKILL.md', 'same');
  rebindCodexReceipt(a, b, receipt);
  assert.ok(confirmedCodexCopy(a, b, receipt));
  put(b, 'extra.txt', 'mine');
  assert.equal(confirmedCodexCopy(a, b, receipt), false);
  assert.throws(() => rebindCodexReceipt(a, b, receipt));
});
