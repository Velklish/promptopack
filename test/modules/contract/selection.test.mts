import assert from 'node:assert/strict';
import { linkSync, readFileSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  readBaseSelection,
  readModuleSelection,
  writeModuleSelection,
  resolveModuleBundle,
  validateModuleSections,
  type ModuleSectionValidator,
} from 'promptopack';
import { put, scratch } from '../../support/fixtures.mts';
import { localTest, manifest, skill } from '../fixtures.mts';

const repo = 'https://example.org/demo';
const policy = {
  mandatoryBaseName: 'demo',
  allowedRepoOrigins: ['https://example.org/'],
  passthroughWorkspaceKeys: ['hostState'],
  passthroughManifestFields: ['hostField'],
};

test('legacy contracts remain readable; version 3 enforces role, extension boundaries and policy', (t) => {
  const root = scratch(t);
  function validate(data: unknown, local = false) {
    put(root, 'module.json', JSON.stringify(data));
    return validateModuleSections(root, [], { policy, local });
  }
  for (const schemaVersion of [undefined, 1, 2])
    for (const baseContract of ['1', '2']) {
      const data = { name: 'legacy', version: '1.0.0', schemaVersion, baseContract };
      assert.deepEqual(validate(data), []);
      assert.throws(() => validate({ ...data, role: 'base' }), /version 3/);
    }
  assert.deepEqual(validate({ ...manifest, role: 'base', hostField: 1 }), []);
  assert.throws(() => validate({ ...manifest, role: 'base' }, true), /role/);
  for (const change of [
    { name: 'other', role: 'base' },
    { baseContract: '3' },
    { schemaVersion: 4 },
    { minCli: 'broken' },
    { unknown: true },
    { declaredExtensions: ['name'] },
    { declaredExtensions: ['x', 'x'] },
    { machineHooks: {} },
    { rules: ['../bad'] },
    { appliesTo: { repos: ['project'] } },
    { externalSkills: [{ repo: 'https://example.org.invalid/demo', ref: 'main', path: '.' }] },
  ]) {
    assert.throws(() => validate({ ...manifest, ...change }), Error);
  }
  assert.deepEqual(validate({ ...manifest, declaredExtensions: ['reviewer'], reviewer: {} }), [
    { path: 'reviewer', message: 'Extension not loaded: reviewer' },
  ]);
});

test('section validation distinguishes unverified declarations from physical skills', async (t) => {
  const root = localTest(t);
  const dir = path.join(root, 'module');
  const ext = path.join(root, 'external');
  const coords = { repo, ref: 'main', path: 'docs' };
  put(
    dir,
    'module.json',
    JSON.stringify({
      ...manifest,
      declaredExtensions: ['checks'],
      checks: { enabled: true },
      externalSkills: [{ ...coords, skills: ['guide', 'ignored'], exclude: ['ignored'] }],
    }),
  );
  put(dir, 'skills/own/SKILL.md', skill('own'));
  const file = put(ext, 'docs/guide/SKILL.md', skill('guide'));
  const validator: ModuleSectionValidator = {
    key: 'checks',
    validate(value, context) {
      assert.deepEqual(value, { enabled: true });
      assert.equal(context.baseSelection, null);
      assert.equal(context.owner, 'demo');
      assert.ok(context.skillExists('own'));
      assert.ok(!context.skillExists('ignored'));
      assert.ok(!context.skillExists('guide', { includeExternal: false }));
      assert.ok(!context.skillExists('../guide'));
      assert.throws(() => context.readJson('../module.json'));
      assert.ok(context.readJson('module.json'));
      const [external] = context.listExternalSkills();
      return [{ message: context.skillExists('guide') ? external.status : 'missing' }];
    },
  };
  assert.deepEqual(validateModuleSections(dir, [validator]), [
    { path: 'checks', message: 'external-unverified' },
  ]);
  const bundle = await resolveModuleBundle(
    { name: 'demo', repo, ref: 'main' },
    { localOverrides: { modules: { demo: dir }, externalSkills: { [repo + '.git']: ext } } },
  );
  const validate = () =>
    validateModuleSections(dir, [validator], { externalSkills: bundle.modules[0].externalSkills });
  assert.equal(validate()[0].message, 'resolved');
  unlinkSync(file);
  assert.equal(validate()[0].message, 'missing');
  symlinkSync(path.join(dir, 'module.json'), file);
  assert.throws(validate, /Unsafe file/);
});

test('v3 base selection reads the installed module and preserves host state across guarded writes', (t) => {
  const root = realpathSync(scratch(t));
  const tag = 'v1.0.0';
  const base = { name: 'demo', role: 'base', repo, tag };
  const state = {
    schemaVersion: 3,
    modules: [base, { name: 'shared', repo, tag, default: false }],
    tools: [],
    recommendations: { shared: true },
    hostState: { retain: 1 },
  };
  const file = put(root, '.agents/workspace.json', JSON.stringify(state));
  const dir = path.join(root, '.agents/base');
  put(root, '.agents/modules/demo/module.json', JSON.stringify({ ...manifest, role: 'base' }));
  symlinkSync('modules/demo', dir, 'dir');
  assert.deepEqual(readBaseSelection(root, policy), { dir, repo, ref: tag, version: '1.0.0' });
  assert.throws(() => readBaseSelection(root), /hostState/);
  const before = readModuleSelection(root, policy);
  assert.equal(before.modules.length, 1);
  assert.ok(before.modules[0].enabled);
  writeModuleSelection(root, before.revision, { shared: false }, policy);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...state, overrides: { shared: false } });
  const after = readModuleSelection(root, policy);
  assert.equal(after.modules[0].enabled, false);
  assert.throws(() => writeModuleSelection(root, before.revision, {}, policy), /Stale/);
  const local = (name: string, role?: string) =>
    put(root, 'modules.local.json', JSON.stringify({ modules: [{ name, role, tag, repo }] }));
  local('mine');
  assert.throws(() => writeModuleSelection(root, after.revision, {}, policy), /Stale/);
  local('shared');
  assert.throws(() => readModuleSelection(root, policy), /Duplicate/);
  local('mine', 'base');
  assert.throws(() => readModuleSelection(root, policy), /base/);
  for (const [code, bad] of Object.entries({
    fields: { tag: '' },
    default: { default: 0 },
    host: { repo: 'https://other.example/demo' },
    name: { name: '../mine' },
    releaseSha: { releaseSha: 'abcdef' },
  })) {
    put(root, 'modules.local.json', JSON.stringify({ modules: [{ name: 'mine', repo, tag, ...bad }] }));
    assert.throws(() => readModuleSelection(root, policy), { code });
  }
  unlinkSync(path.join(root, 'modules.local.json'));
  linkSync(file, path.join(root, 'alias'));
  assert.throws(() => readModuleSelection(root, policy), /Unsafe/);
});
