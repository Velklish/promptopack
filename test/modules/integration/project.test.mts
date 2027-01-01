import assert from 'node:assert/strict';
import fs, {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import {
  installProject,
  readModuleDeclaration,
  renderModuleDeclaration,
  type InstallProjectOptions,
  type ModuleHostPolicy,
} from 'promptopack';
import { put, scratch } from '../../support/fixtures.mts';
import { git, localTest, manifest, repository, skill } from '../fixtures.mts';

const policy: ModuleHostPolicy = {
  declarationHeadings: [{ heading: 'Project packs', columns: ['Pack', 'Pin', 'Origin'] }],
};
const row = { name: 'demo', source: 'https://example.org/demo.git', version: 'v1.0.0' };

test('host declaration syntax round trips, skips examples and rejects conflicting or malformed rows', () => {
  const table = renderModuleDeclaration([row], policy);
  assert.ok(table.includes('| Pack | Pin | Origin |'));
  assert.deepEqual(readModuleDeclaration(table, policy), [row]);
  assert.equal(readModuleDeclaration(table), null);
  assert.equal(readModuleDeclaration(`\`\`\`md\n${table}\n\`\`\`\n<!--\n${table}\n-->`, policy), null);
  assert.deepEqual(readModuleDeclaration(renderModuleDeclaration([])), []);
  assert.throws(
    () => readModuleDeclaration(table.replace('Pin', 'Other'), policy),
    /Invalid module declaration/,
  );
  assert.throws(
    () => readModuleDeclaration(table + '| demo | v2.0.0 | https://example.org/demo |', policy),
    /Conflicting/,
  );
  assert.throws(() => readModuleDeclaration(table + '| demo | oops |', policy), /Invalid module declaration/);
});

function releases(root: string) {
  const mod = repository(root, 'demo.git');
  mod.put('module.json', JSON.stringify({ ...manifest, rules: ['setup.md'] }));
  mod.put('rules/setup.md', 'First release');
  mod.put('skills/hello/SKILL.md', skill('hello', 'First release'));
  mod.put('subagents/read.yaml', 'name: reader\ndescription: Check files\nprompt: Inspect files\n');
  mod.put('mcp/servers.json', JSON.stringify({ docs: { url: 'https://example.org/mcp' } }));
  const sha = mod.commit(row.version);
  mod.put('skills/hello/SKILL.md', skill('hello', 'Second release'));
  mod.commit('v2.0.0');
  return { mod, sha };
}

test('a project pin wins in a linked worktree; symlink and copy share transactional native output and exclusions', async (t) => {
  const root = realpathSync(scratch(t));
  const { mod, sha } = releases(root);
  put(
    root,
    '.agents/workspace.json',
    JSON.stringify({ schemaVersion: 3, modules: [{ name: 'demo', repo: mod.repo, tag: 'v2.0.0' }] }),
  );
  const primary = repository(root, 'primary');
  primary.put('AGENTS.md', renderModuleDeclaration([{ ...row, source: mod.repo }], policy));
  primary.commit();
  const checkoutDir = path.join(root, 'checkout');
  git(primary.dir, 'worktree', 'add', '--detach', checkoutDir);
  const opts: InstallProjectOptions = {
    workspaceRoot: root,
    matchBySignals: true,
    checkoutDir,
    harnesses: ['codex'],
    storeDir: path.join(root, 'store'),
    excludeMode: 'git-info-exclude',
    policy,
  };
  const link = path.join(checkoutDir, '.agents/modules/demo');
  const file = path.join(checkoutDir, '.codex/skills/hello/SKILL.md');
  const exclude = path.join(primary.dir, '.git/info/exclude');
  const old = readFileSync(exclude, 'utf8');
  const preview = await installProject({ ...opts, dryRun: true });
  assert.ok(preview.writes.includes('.agents/modules/demo'));
  assert.equal(readFileSync(exclude, 'utf8'), old);
  assert.ok(!existsSync(path.join(checkoutDir, '.agents')));
  const installed = await installProject(opts);
  assert.equal(installed.modules[0].sha, sha);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(realpathSync(link), installed.modules[0].dir);
  assert.match(readFileSync(file, 'utf8'), /First release/);
  assert.ok(existsSync(path.join(checkoutDir, '.codex/agents/reader.toml')));
  assert.match(readFileSync(path.join(checkoutDir, '.codex/config.toml'), 'utf8'), /example.org/);
  assert.ok(readFileSync(exclude, 'utf8').includes('/.agents/modules/'));
  assert.equal(git(checkoutDir, 'status', '--porcelain'), '');
  const copy = await installProject({ ...opts, bindingMode: 'copy' });
  assert.ok(copy.removes.includes('.agents/modules/demo'));
  assert.equal(lstatSync(link, { throwIfNoEntry: false }), undefined);
  assert.ok(!readFileSync(exclude, 'utf8').includes('/.agents/modules/'));
  assert.ok(lstatSync(file).isFile());
  assert.equal(git(checkoutDir, 'status', '--porcelain'), '');
  const again = await installProject({ ...opts, bindingMode: 'copy' });
  assert.deepEqual(again.writes, []);
  mkdirSync(path.dirname(link), { recursive: true });
  symlinkSync(primary.dir, link, 'dir');
  await assert.rejects(installProject(opts), /Unmanaged/);
  assert.equal(realpathSync(link), primary.dir);
});

test('a late write failure rolls back the binding, rendered skill and exclusion changes together', async (t) => {
  const root = localTest(t);
  const project = repository(root, 'project');
  project.put('AGENTS.md', renderModuleDeclaration([row]));
  project.commit();
  const demo = path.join(root, 'demo');
  put(demo, 'module.json', JSON.stringify(manifest));
  put(demo, 'skills/check/SKILL.md', skill('check'));
  const link = path.join(project.dir, '.agents/modules/demo');
  const output = path.join(project.dir, '.codex/skills/check/SKILL.md');
  const exclude = path.join(project.dir, '.git/info/exclude');
  const before = readFileSync(exclude, 'utf8');
  const rename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === path.join(project.dir, '.agents/manifest.json')) {
      assert.equal(realpathSync(link), demo);
      assert.ok(existsSync(output));
      throw Error('Simulated disk failure');
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      installProject({ checkoutDir: project.dir, harnesses: ['codex'], localOverrides: { modules: { demo } } }),
      /Simulated disk failure/,
    );
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(lstatSync(link, { throwIfNoEntry: false }), undefined);
  assert.ok(!existsSync(output));
  assert.equal(readFileSync(exclude, 'utf8'), before);
});

function signalWorkspace(root: string) {
  const entries = [
    ['wrong', { tags: ['node'], gitlabGroups: ['teams'] }],
    ['disabled', { tags: ['node'] }],
    ['group', { gitlabGroups: ['team'] }],
    ['marker', { markers: ['.selected'] }],
    ['first', { tags: ['node'], gitlabGroups: ['team/'] }],
    ['last', { tags: ['node'] }],
  ] as const;
  const modules = entries.map(([name, appliesTo]) => {
    put(
      root,
      `.agents/modules/${name}/module.json`,
      JSON.stringify({ ...manifest, name, appliesTo, gitlabGroups: ['unrelated'] }),
    );
    return { name, repo: `https://example.org/${name}`, tag: 'v1.0.0' };
  });
  put(
    root,
    '.agents/workspace.json',
    JSON.stringify({ schemaVersion: 3, modules, overrides: { disabled: false } }),
  );
  const opts = {
    workspaceRoot: root,
    matchBySignals: true,
    harnesses: ['codex'],
    dryRun: true,
    localOverrides: {
      modules: Object.fromEntries(modules.map((m) => [m.name, path.join(root, '.agents/modules', m.name)])),
    },
  } satisfies Omit<InstallProjectOptions, 'checkoutDir'>;
  return async (checkoutDir: string, policy?: ModuleHostPolicy) =>
    (await installProject({ ...opts, checkoutDir, policy })).modules.map((m) => m.name);
}

test('only the repos zone accepts workspace signals, even with unscoped tags and markers', async (t) => {
  const root = localTest(t);
  const match = signalWorkspace(root);
  for (const zone of ['external', 'sandbox', 'other']) {
    const checkout = repository(root, `${zone}/app`);
    checkout.put('.selected', '');
    checkout.put('AGENTS.md', '## Tags\nnode\n');
    git(checkout.dir, 'remote', 'add', 'origin', 'https://example.org/team/app.git');
    assert.deepEqual(await match(checkout.dir), []);
  }
});

test('standalone groups use the local origin and reject missing, invalid and disallowed origins', async (t) => {
  const root = localTest(t);
  const match = signalWorkspace(path.join(root, 'workspace'));
  const checkout = repository(root, 'app');
  checkout.put('package.json', '{}');
  const policy = { allowedRepoOrigins: ['https://example.org/'] };
  assert.deepEqual(await match(checkout.dir, policy), []);
  for (const origin of ['not-a-url', 'https://other.example/team/app.git']) {
    git(checkout.dir, 'config', '--local', 'remote.origin.url', origin);
    assert.deepEqual(await match(checkout.dir, policy), []);
  }
  git(checkout.dir, 'config', '--local', 'remote.origin.url', 'https://example.org/team/app.git');
  assert.deepEqual(await match(checkout.dir, policy), ['first']);
  assert.deepEqual(await match(checkout.dir), ['first']);
});

test('signals rank declared tags, markers, detections and groups; tags require a group match when scoped', async (t) => {
  const root = localTest(t);
  const checkoutDir = path.join(root, 'repos/team/app');
  const select = signalWorkspace(root);
  const match = () => select(checkoutDir);
  const marker = put(checkoutDir, '.selected', '');
  put(checkoutDir, 'package.json', '{}');
  const tags = put(checkoutDir, 'AGENTS.md', '## Tags\n\n- `node`\n');
  assert.deepEqual(await match(), ['first']);
  unlinkSync(tags);
  assert.deepEqual(await match(), ['marker']);
  unlinkSync(marker);
  assert.deepEqual(await match(), ['first']);
  put(checkoutDir, 'AGENTS.md', '## Tags\n\npython\n');
  assert.deepEqual(await match(), ['group']);
  put(checkoutDir, 'AGENTS.md', renderModuleDeclaration([]));
  assert.deepEqual(await match(), []);
});

test('project installs refuse base, account hooks and workspace-only modules before delivery', async (t) => {
  const root = localTest(t);
  const checkoutDir = path.join(root, 'project');
  const demo = path.join(root, 'demo');
  put(checkoutDir, 'AGENTS.md', renderModuleDeclaration([row]));
  const machineHooks = {
    files: ['run.js'],
    agents: { codex: { args: [], hooks: [{ owner: 'demo', event: 'Stop', script: 'run.js' }] } },
  };
  for (const extra of [{ workspaceOnly: true }, { role: 'base' }, { machineHooks }]) {
    put(demo, 'module.json', JSON.stringify({ ...manifest, ...extra }));
    await assert.rejects(
      installProject({ checkoutDir, harnesses: ['codex'], localOverrides: { modules: { demo } } }),
      /requires a workspace/,
    );
  }
  assert.ok(!existsSync(path.join(checkoutDir, '.agents')));
});
