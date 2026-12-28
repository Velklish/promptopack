import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { applyWorkspaceHooks, planWorkspaceHooks } from 'promptopack';
import { put, scratch } from '../../support/fixtures.mts';

const settings = '.claude/settings.json';
const receipt = '.promptopack/hooks/claude/preferences.json';
const selection = (root: string, preferences: import('promptopack').WorkspaceHookInput['preferences']) => ({
  root,
  target: 'claude' as const,
  enabled: true,
  hooks: [],
  preferences,
});
const directorySource = (directory: string) => ({ source: { source: 'directory', path: directory } });
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('project plugin flags and directory sources without claiming foreign settings', (t) => {
  const root = scratch(t);
  const foreign = {
    enabledPlugins: { 'user@tools': false },
    extraKnownMarketplaces: { user: { source: { source: 'github', repo: 'sample/tools' } } },
    theme: 'dark',
  };
  const file = put(root, settings, JSON.stringify(foreign));
  const input = selection(root, {
    enabledPlugins: { 'user@tools': true, 'tool@tools': true, 'other@tools': false },
    localMarketplaces: { user: root, tools: root },
  });
  const plan = planWorkspaceHooks(input);
  assert.deepEqual(plan.diagnostics, [
    { code: 'preference-conflict', target: 'claude', field: 'localMarketplaces' },
    { code: 'preference-conflict', target: 'claude', field: 'enabledPlugins' },
  ]);
  assert.deepEqual(read(file), foreign);
  assert.deepEqual(applyWorkspaceHooks(input), plan);
  assert.deepEqual(read(file), {
    ...foreign,
    enabledPlugins: { ...foreign.enabledPlugins, 'tool@tools': true, 'other@tools': false },
    extraKnownMarketplaces: { ...foreign.extraKnownMarketplaces, tools: directorySource(root) },
  });
  assert.equal(fs.existsSync(path.join(root, '.claude/settings.local.json')), false);
  assert.equal(applyWorkspaceHooks(input).changed, false);
  applyWorkspaceHooks(selection(root, { enabledPlugins: { 'tool@tools': false } }));
  assert.deepEqual(read(file), {
    ...foreign,
    enabledPlugins: { ...foreign.enabledPlugins, 'tool@tools': false },
  });
  applyWorkspaceHooks(selection(root, {}));
  assert.deepEqual(read(file), foreign);
  assert.equal(fs.existsSync(path.join(root, receipt)), false);
});

test('upgrade and downgrade a version 2 receipt with a generated marketplace and a pre-existing plugin map', (t) => {
  const root = scratch(t);
  const fields = {
    enableAllProjectMcpServers: true,
    extraKnownMarketplaces: { tools: directorySource(root) },
    enabledPlugins: { 'tool@tools': true },
    skillOverrides: { sample: 'off' },
  };
  const original = JSON.stringify(fields, null, 2) + '\n';
  const file = put(root, settings, original);
  const containers = ['extraKnownMarketplaces', 'skillOverrides'];
  const state = put(
    root,
    receipt,
    JSON.stringify({ version: 2, fields, containers, digest: hash('sha256', original) }),
  );
  const preferences = {
    enableProjectServers: true,
    localMarketplaces: { tools: root },
    enabledPlugins: { 'tool@tools': true },
    disabledSkills: ['sample'],
  };
  assert.equal(applyWorkspaceHooks(selection(root, preferences)).changed, false);
  const updated = { ...preferences, enabledPlugins: { 'tool@tools': false } };
  applyWorkspaceHooks(selection(root, updated));
  assert.deepEqual(read(file), { ...fields, enabledPlugins: updated.enabledPlugins });
  assert.deepEqual(read(state), {
    version: 2,
    fields: read(file),
    containers,
    digest: hash('sha256', fs.readFileSync(file)),
  });
  applyWorkspaceHooks(selection(root, { enableProjectServers: true }));
  assert.deepEqual(read(file), { enableAllProjectMcpServers: true, enabledPlugins: {} });
  assert.deepEqual(read(state).fields, { enableAllProjectMcpServers: true });
});

test('releasing a version 2 flag preserves user entries and their container', (t) => {
  const root = scratch(t);
  const fields = { enabledPlugins: { managed: false } };
  const original = JSON.stringify({ enabledPlugins: { user: true, managed: false } });
  const file = put(root, settings, original);
  const state = put(
    root,
    receipt,
    JSON.stringify({ version: 2, fields, containers: [], digest: hash('sha256', original) }),
  );
  applyWorkspaceHooks(selection(root, {}));
  assert.deepEqual(read(file), { enabledPlugins: { user: true } });
  assert.equal(fs.existsSync(state), false);
});

test('an external edit preserves the edited flag and invalidates container ownership', (t) => {
  const root = scratch(t);
  applyWorkspaceHooks(
    selection(root, { enabledPlugins: { managed: true }, localMarketplaces: { tools: root } }),
  );
  const file = path.join(root, settings);
  fs.writeFileSync(file, JSON.stringify({ ...read(file), enabledPlugins: { managed: false } }));
  applyWorkspaceHooks(selection(root, {}));
  assert.deepEqual(read(file), { enabledPlugins: { managed: false }, extraKnownMarketplaces: {} });
  assert.equal(fs.existsSync(path.join(root, receipt)), false);
});

test('invalid plugin and marketplace selections fail before writing settings or receipts', (t) => {
  const root = scratch(t);
  for (const localMarketplaces of [null, [], { '': root }, { tools: 'relative' }, { tools: 1 }])
    assert.throws(
      () =>
        applyWorkspaceHooks(
          selection(root, { localMarketplaces } as unknown as Parameters<typeof selection>[1]),
        ),
      /Invalid local marketplace/,
    );
  for (const enabledPlugins of [null, [], { managed: 'false' }, { managed: 0 }])
    assert.throws(
      () =>
        applyWorkspaceHooks(selection(root, { enabledPlugins } as unknown as Parameters<typeof selection>[1])),
      /Invalid plugin selection/,
    );
  assert.deepEqual(fs.readdirSync(root), []);
});
