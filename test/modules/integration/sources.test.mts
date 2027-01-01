import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { hash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { resolveModuleBundle, type ExternalSourceLockMap } from 'promptopack';
import { put, scratch } from '../../support/fixtures.mts';
import { git, localTest, manifest, repository, skill } from '../fixtures.mts';

test('one commit has separate full and sparse checkouts, even with concurrent writers', async (t) => {
  const root = realpathSync(scratch(t));
  const storeDir = path.join(root, 'store');
  const source = repository(root, 'example.git');
  source.put('module.json', JSON.stringify({ ...manifest, role: 'base' }));
  source.put('base.json', JSON.stringify({ version: '1.0.0', baseContract: '2' }));
  source.put('docs/guide.md', 'authoring');
  source.put('rules/AGENTS.md', 'delivered');
  const ref = source.commit();
  const request = { name: 'demo', repo: source.repo, ref };
  const expected = path.join(storeDir, 'sources', hash('sha256', source.repo.slice(0, -4)));
  const launch = () =>
    promisify(execFile)(process.execPath, [
      '--input-type=module',
      '-e',
      `
    import { resolveModuleBundle } from 'promptopack';
    const result = await resolveModuleBundle(${JSON.stringify(request)}, ${JSON.stringify({ storeDir })});
    console.log(result.modules[0].dir);
  `,
    ]);
  const winners = await Promise.all([launch(), launch()]);
  for (const winner of winners) assert.equal(winner.stdout.trim(), path.join(expected, 'full', ref));
  const full = await resolveModuleBundle(request, { storeDir });
  const base = await resolveModuleBundle({ ...request, profile: 'base' }, { storeDir });
  assert.equal(base.modules[0].dir, path.join(expected, 'base', ref));
  assert.equal(base.externalLock[`demo@${ref}`].profile, 'base');
  assert.ok(existsSync(path.join(full.modules[0].dir, 'docs/guide.md')));
  assert.ok(!existsSync(path.join(base.modules[0].dir, 'docs/guide.md')));
  assert.equal(readFileSync(base.rules[0], 'utf8'), 'delivered');
  assert.equal(git(base.modules[0].dir, 'status', '--porcelain'), '');
  await assert.rejects(
    resolveModuleBundle(request, { storeDir, externalLock: base.externalLock }),
    /Invalid module lock/,
  );
  const file = full.rules[0];
  const link = path.join(root, 'duplicate');
  linkSync(file, link);
  await assert.rejects(resolveModuleBundle(request, { storeDir }), /Unsafe store/);
  unlinkSync(link);
  chmodSync(file, 0o666);
  if (process.getuid) await assert.rejects(resolveModuleBundle(request, { storeDir }), /Unsafe store/);
  chmodSync(file, 0o644);
  writeFileSync(file, 'modified');
  await assert.rejects(resolveModuleBundle(request, { storeDir }), /Changed snapshot/);
  unlinkSync(file);
  symlinkSync(base.rules[0], file);
  await assert.rejects(resolveModuleBundle(request, { storeDir }), /Unsafe store/);
});

test('remote snapshots index the verified commit per profile without rewriting it during offline replay', async (t) => {
  const root = realpathSync(scratch(t));
  const storeDir = path.join(root, 'store');
  const source = repository(root, 'fixture.git');
  source.put('module.json', JSON.stringify(manifest));
  const ref = 'v1.0.0';
  const sha = source.commit(ref);
  const repo = 'https://example.org/demo.git';
  const request = { name: 'demo', repo, ref };
  const policy = {
    resolveGitAuth: () => ({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${source.repo}.insteadOf`,
      GIT_CONFIG_VALUE_0: repo,
    }),
  };
  const { modules, externalLock } = await resolveModuleBundle(request, { storeDir, policy });
  const refs = path.join(path.dirname(modules[0].dir), 'refs');
  const file = path.join(refs, hash('sha256', ref) + '.json');
  const expected = JSON.stringify({ repo, ref, sha, verified: true }) + '\n';
  assert.equal(readFileSync(file, 'utf8'), expected);
  if (process.getuid) {
    assert.equal(lstatSync(refs).mode & 0o777, 0o700);
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
  }
  const inode = lstatSync(file).ino;
  const offline = { storeDir, externalLock, offlineLocked: true };
  await resolveModuleBundle(request, offline);
  assert.equal(lstatSync(file).ino, inode);
  unlinkSync(file);
  await resolveModuleBundle(request, offline);
  assert.equal(readFileSync(file, 'utf8'), expected);
  rmSync(refs, { recursive: true });
  symlinkSync(source.dir, refs, 'dir');
  await assert.rejects(resolveModuleBundle(request, offline), /Unsafe store/);
});

test('floating resolution is opt-in and latest selects a stable release by numeric version', async (t) => {
  const root = realpathSync(scratch(t));
  const storeDir = path.join(root, 'store');
  const source = repository(root, 'versions.git');
  const request = { name: 'demo', repo: source.repo, ref: 'latest' };
  source.put('module.json', JSON.stringify(manifest));
  source.commit('v1.2.0');
  source.put('module.json', JSON.stringify({ ...manifest, version: '1.10.0' }));
  const stable = source.commit('1.10.0');
  source.put('module.json', JSON.stringify({ ...manifest, version: '2.0.0-rc.1' }));
  source.commit('v2.0.0-rc.1');
  await assert.rejects(resolveModuleBundle(request, { storeDir }), /pinned/);
  const result = await resolveModuleBundle(request, { storeDir, allowFloatingRefs: true });
  assert.equal(result.modules[0].sha, stable);
  assert.equal(result.externalLock['demo@latest'].moduleSha, stable);
});

test('tracked links outside selected skills are verified as link blobs without following them', async (t) => {
  const root = realpathSync(scratch(t));
  const storeDir = path.join(root, 'store');
  const external = repository(root, 'shared.git');
  external.put('catalog/guide/SKILL.md', skill('guide'));
  external.put('catalog/other/SKILL.md', skill('other'));
  symlinkSync('missing', path.join(external.dir, 'outside'));
  symlinkSync('guide', path.join(external.dir, 'catalog/alias'));
  symlinkSync('SKILL.md', path.join(external.dir, 'catalog/other/link'));
  const ref = external.commit();
  const source = repository(root, 'module.git');
  const select = (name: string) => {
    const externalSkills = [{ repo: external.repo, ref, path: 'catalog', skills: [name] }];
    source.put('module.json', JSON.stringify({ ...manifest, externalSkills }));
    return { name: manifest.name, repo: source.repo, ref: source.commit() };
  };
  const request = select('guide');
  const bundle = await resolveModuleBundle(request, { storeDir });
  assert.deepEqual(
    bundle.skills.map((s) => s.name),
    ['guide'],
  );
  await assert.rejects(resolveModuleBundle(select('alias'), { storeDir }), /Unsafe skill: alias/);
  await assert.rejects(resolveModuleBundle(select('other'), { storeDir }), /Unsafe file: link/);
  const dir = path.resolve(bundle.skills[0].dirAbs, '../..');
  const replay = () =>
    resolveModuleBundle(request, { storeDir, externalLock: bundle.externalLock, offlineLocked: true });
  const metadataLink = path.join(dir, '.git/alias');
  symlinkSync('HEAD', metadataLink);
  await assert.rejects(replay(), /Unsafe store entry/);
  unlinkSync(metadataLink);
  const link = path.join(dir, 'outside');
  unlinkSync(link);
  symlinkSync('changed', link);
  await assert.rejects(replay(), /Changed snapshot file: outside/);
  unlinkSync(link);
  writeFileSync(link, 'missing');
  await assert.rejects(replay(), /Changed snapshot file: outside/);
});

test('committed links cannot supply module manifests or declared rules', async (t) => {
  const root = realpathSync(scratch(t));
  const storeDir = path.join(root, 'store');
  const source = repository(root, 'module.git');
  const run = () =>
    resolveModuleBundle({ name: manifest.name, repo: source.repo, ref: source.commit() }, { storeDir });
  source.put('data.json', JSON.stringify(manifest));
  const file = path.join(source.dir, 'module.json');
  symlinkSync('data.json', file);
  await assert.rejects(run(), /Unsafe file: module.json/);
  unlinkSync(file);
  source.put('module.json', JSON.stringify({ ...manifest, rules: ['guide.md'] }));
  source.put('rules/doc.md', 'Example');
  symlinkSync('doc.md', path.join(source.dir, 'rules/guide.md'));
  await assert.rejects(run(), /Unsafe file: rules\/guide.md/);
});

test('a permissive umask cannot publish writable snapshots or change a link target', async (t) => {
  const root = realpathSync(scratch(t));
  const storeDir = path.join(root, 'store');
  const source = repository(root, 'module.git');
  source.put('module.json', JSON.stringify(manifest));
  chmodSync(source.put('bin/run', 'example'), 0o755);
  const target = put(root, 'outside', 'private');
  chmodSync(target, 0o666);
  symlinkSync(target, path.join(source.dir, 'link'));
  const ref = 'v1.0.0';
  source.commit(ref);
  const request = { name: manifest.name, repo: source.repo, ref };
  const previous = process.umask(0o000);
  try {
    const { modules } = await resolveModuleBundle(request, { storeDir });
    const { dir } = modules[0];
    for (const rel of ['.', '.git', '.git/config', 'module.json', 'bin', 'bin/run']) {
      assert.equal(lstatSync(path.join(dir, rel)).mode & 0o222, 0o200, rel);
    }
    assert.ok(lstatSync(path.join(dir, 'bin/run')).mode & 0o100);
    assert.equal(lstatSync(target).mode & 0o777, 0o666);
    await resolveModuleBundle(request, { storeDir });
  } finally {
    process.umask(previous);
  }
});

test('an unsupported gitlink never appears at the final address or leaves a staging tree', async (t) => {
  const root = realpathSync(scratch(t));
  const source = repository(root, 'unsafe.git');
  source.put('module.json', JSON.stringify(manifest));
  const initial = source.commit();
  git(source.dir, 'update-index', '--add', '--cacheinfo', `160000,${initial},nested`);
  git(source.dir, 'commit', '-m', 'Add gitlink');
  const ref = git(source.dir, 'rev-parse', 'HEAD');
  const storeDir = path.join(root, 'store');
  const request = { name: 'demo', repo: source.repo, ref };
  await assert.rejects(resolveModuleBundle(request, { storeDir }), /Invalid snapshot file: nested/);
  const files = readdirSync(storeDir, { recursive: true, encoding: 'utf8' });
  assert.ok(!files.some((file) => file.includes(ref) || file.includes('.stage-')));
  rmSync(path.join(storeDir, 'sources'), { recursive: true });
  symlinkSync(source.dir, path.join(storeDir, 'sources'), 'dir');
  await assert.rejects(resolveModuleBundle(request, { storeDir }), /Unsafe store/);
});

async function lockFixture(t: TestContext) {
  const root = realpathSync(scratch(t));
  const storeDir = path.join(root, 'store');
  const external = repository(root, 'external.git');
  external.put('guide/SKILL.md', skill('guide', 'original'));
  external.put('omit/SKILL.md', skill('omit'));
  const resolvedSha = external.commit();
  const source = repository(root, 'module.git');
  const coords = { repo: external.repo.slice(0, -4), ref: 'main', path: '.' };
  source.put(
    'module.json',
    JSON.stringify({
      ...manifest,
      externalSkills: [
        { ...coords, exclude: ['omit'] },
        { ...coords, skills: [] },
      ],
    }),
  );
  const ref = 'v1.0.0';
  const moduleSha = source.commit(ref);
  const request = { name: 'demo', repo: source.repo.slice(0, -4), ref };
  const calls: string[] = [];
  const policy = {
    resolveGitAuth(repo: string) {
      calls.push(repo);
      return {};
    },
  };
  const bundle = await resolveModuleBundle([request], { storeDir, policy });
  const externalLock: ExternalSourceLockMap = JSON.parse(JSON.stringify(bundle.externalLock));
  return {
    root,
    storeDir,
    source,
    external,
    request,
    calls,
    policy,
    bundle,
    externalLock,
    moduleSha,
    resolvedSha,
  };
}

test('lock round trips preserve root, omitted filters and empty filters and reject mismatched entries', async (t) => {
  const { request, storeDir, bundle, calls, source, external, moduleSha, resolvedSha, externalLock } =
    await lockFixture(t);
  const { ref } = request;
  assert.deepEqual(
    bundle.skills.map((s) => s.name),
    ['guide'],
  );
  assert.deepEqual([...new Set(calls)], [source.repo, external.repo]);
  const locked = { repo: external.repo, ref: 'main', path: '', resolvedSha };
  const key = `demo@${ref}`;
  assert.deepEqual(externalLock, {
    [key]: {
      name: 'demo',
      repo: source.repo,
      ref,
      moduleSha,
      profile: 'full' as const,
      externalSkills: [
        { ...locked, exclude: ['omit'] },
        { ...locked, skills: [] },
      ],
    },
  });
  await assert.rejects(
    resolveModuleBundle(request, { storeDir, requireLockedExternalSkills: true }),
    /Missing external lock/,
  );
  for (const change of [
    { repo: external.repo },
    { moduleSha: 'invalid' },
    { ref: 'v1.2.0' },
    { externalSkills: [locked, locked] },
  ]) {
    await assert.rejects(
      resolveModuleBundle(request, { storeDir, externalLock: { [key]: { ...externalLock[key], ...change } } }),
      /lock/,
    );
  }
});

test('lock replay pins floating external branches, detects a moved tag and works offline', async (t) => {
  const { root, storeDir, source, external, request, calls, policy, externalLock } = await lockFixture(t);
  const frozen = { storeDir, externalLock, requireLockedExternalSkills: true };
  external.put('guide/SKILL.md', skill('guide', 'new version'));
  external.commit();
  calls.length = 0;
  const replay = await resolveModuleBundle(request, { ...frozen, storeDir: path.join(root, 'cold'), policy });
  assert.deepEqual(replay.externalLock, externalLock);
  assert.match(readFileSync(path.join(replay.skills[0].dirAbs, 'SKILL.md'), 'utf8'), /original/);
  assert.equal(calls.filter((repo) => repo === external.repo).length, 1);
  source.put('updated', 'new');
  source.commit(request.ref);
  await assert.rejects(resolveModuleBundle(request, frozen), /Moved tag/);
  renameSync(source.dir, source.dir + '.gone');
  renameSync(external.dir, external.dir + '.gone');
  const offline = {
    ...frozen,
    offlineLocked: true,
    policy: {
      resolveGitAuth() {
        throw Error('Network access');
      },
    },
  };
  assert.deepEqual((await resolveModuleBundle(request, offline)).externalLock, externalLock);
  await assert.rejects(
    resolveModuleBundle(request, { ...offline, storeDir: path.join(root, 'empty') }),
    /Missing offline snapshot/,
  );
});

test('local overrides select both trees, enforce path and text safety and never mint a release lock', async (t) => {
  const root = localTest(t);
  const request = { name: 'demo', repo: 'https://example.org/demo', ref: 'v1.0.0' };
  const repo = 'https://example.org/shared';
  const mod = path.join(root, 'mod');
  const ext = path.join(root, 'ext');
  const options = { localOverrides: { modules: { demo: mod }, externalSkills: { [repo + '.git']: ext } } };
  const run = () => resolveModuleBundle(request, options);
  const setPath = (subtree: string) =>
    put(
      mod,
      'module.json',
      JSON.stringify({
        ...manifest,
        externalSkills: [{ repo, path: subtree, ref: 'main', skills: ['outer'] }],
      }),
    );
  setPath('bad/../skills');
  await assert.rejects(run(), /externalSkills.path/);
  setPath('skills');
  put(mod, 'skills/local/SKILL.md', skill('local'));
  await assert.rejects(run(), /ENOENT/);
  const file = put(ext, 'skills/outer/SKILL.md', skill('outer'));
  const result = await run();
  assert.deepEqual(
    result.skills.map((s) => s.name),
    ['local', 'outer'],
  );
  assert.deepEqual(result.externalLock, {});
  const extra = put(ext, 'skills/outer/info', 'bad\0text');
  await assert.rejects(run(), /NUL/);
  writeFileSync(extra, Buffer.from([0xff]));
  await assert.rejects(run(), /utf-8/i);
  unlinkSync(extra);
  unlinkSync(file);
  await assert.rejects(run(), /SKILL.md/);
});

test('CI rejects local overrides before accessing any sources', async () => {
  const previous = process.env.CI;
  try {
    process.env.CI = 'true';
    await assert.rejects(
      resolveModuleBundle([], { localOverrides: { modules: { demo: process.cwd() } } }),
      /forbidden in CI/,
    );
  } finally {
    if (previous === undefined) delete process.env.CI;
    else process.env.CI = previous;
  }
});
