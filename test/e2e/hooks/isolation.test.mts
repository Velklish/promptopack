import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { scratch, put } from '../../support/fixtures.mts';

const paths = {
  antigravity: '.agents/hooks.json',
  claude: '.claude/settings.json',
  codex: '.codex/hooks.json',
  cursor: '.cursor/hooks.json',
};
const hook = { owner: 'test', event: 'Stop', command: 'sample' };
function cli(root: string, binary: string, target: string, command: string, preload?: string) {
  const config = put(
    path.dirname(root),
    `${target}.json`,
    JSON.stringify({
      root,
      target,
      enabled: true,
      hooks: [command === 'interrupt' ? { ...hook, command: 'updated' } : hook],
    }),
  );
  return spawnSync(
    process.execPath,
    [
      ...(preload ? ['--import', preload] : []),
      binary,
      `hooks-${command === 'interrupt' ? 'apply' : command}`,
      '--config',
      config,
    ],
    { cwd: root, encoding: 'utf8' },
  );
}
function readResult(result: import('node:child_process').SpawnSyncReturns<string>) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
function image(file: string) {
  return { bytes: fs.readFileSync(file, 'base64'), mode: fs.statSync(file).mode };
}

for (const [target, document] of Object.entries(paths)) {
  function applyIsolatedHooks(t: TestContext) {
    const dir = fs.realpathSync(scratch(t)),
      root = path.join(dir, 'workspace'),
      pkg = path.join(dir, 'node_modules', 'promptopack');
    fs.mkdirSync(root);
    fs.mkdirSync(pkg, { recursive: true });
    fs.copyFileSync('package.json', path.join(pkg, 'package.json'));
    fs.cpSync('bin', path.join(pkg, 'bin'), { recursive: true });
    const sourceDist = path.resolve('dist');
    fs.cpSync(sourceDist, path.join(pkg, 'dist'), {
      recursive: true,
      filter: (file) => {
        const [layout, adapters, name, entry] = path.relative(sourceDist, file).split(path.sep);
        return (
          layout !== 'layout' ||
          adapters !== 'adapters' ||
          !entry ||
          name === target ||
          entry === 'descriptor.js'
        );
      },
    });
    fs.symlinkSync(
      path.resolve('node_modules'),
      path.join(pkg, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const binary = path.join(pkg, 'bin', 'promptopack.js');
    const receipt = (id: string) => path.join(root, '.promptopack', 'hooks', id, 'ownership.json');
    const neighbors = [];
    for (const [other, rel] of Object.entries(paths)) {
      if (other === target) continue;
      assert.deepEqual(fs.readdirSync(path.join(pkg, 'dist/layout/adapters', other)), ['descriptor.js']);
      readResult(cli(root, path.resolve('bin/promptopack.js'), other, 'apply'));
      neighbors.push(path.join(root, rel), receipt(other));
    }
    const neighborImages = neighbors.map(image);
    assert.deepEqual(readResult(cli(root, binary, target, 'plan')), { changed: true, shifted: false });
    assert.equal(fs.existsSync(path.join(root, document)), false);
    assert.deepEqual(readResult(cli(root, binary, target, 'inspect')), {
      pending: false,
      ownership: [{ target, ownership: null }],
    });
    assert.deepEqual(readResult(cli(root, binary, target, 'apply')), { changed: true, shifted: false });
    assert.deepEqual(readResult(cli(root, binary, target, 'inspect')), {
      pending: false,
      ownership: [{ target, ownership: { owners: 1, released: 0 } }],
    });
    return { dir, root, pkg, binary, receipt, neighbors, neighborImages };
  }

  test(`${target}: hook CLI plans, inspects, applies and recovers without sibling implementations`, (t) => {
    const { dir, root, pkg, binary, receipt, neighbors, neighborImages } = applyIsolatedHooks(t);
    const selected = [path.join(root, document), receipt(target)];
    const selectedImages = selected.map(image);
    fs.copyFileSync(
      new URL('../../support/observe-publication.mts', import.meta.url),
      path.join(dir, 'observe-publication.mts'),
    );
    const interrupt = put(
      dir,
      'interrupt.mts',
      `
    import {observePublication} from './observe-publication.mts';
    observePublication({after(from,to){if (to === ${JSON.stringify(selected[0])}) process.exit(73);}});
  `,
    );
    assert.equal(cli(root, binary, target, 'interrupt', interrupt).status, 73);
    assert.match(fs.readFileSync(selected[0], 'utf8'), /updated/);
    assert.deepEqual(readResult(cli(root, binary, target, 'inspect')), { pending: true, targets: [target] });
    assert.deepEqual(readResult(cli(root, binary, target, 'recover')), { recovered: true });
    assert.deepEqual(selected.map(image), selectedImages);
    const recoveredPaths = fs.readdirSync(root, { recursive: true }).sort();
    for (const unsupported of ['opencode', 'fixture']) {
      const refused = cli(root, binary, unsupported, 'apply');
      assert.equal(refused.status, 1);
      assert.match(
        refused.stderr,
        unsupported === 'opencode'
          ? /does not support command hooks/
          : /Select Claude Code, Codex, Cursor or Antigravity/,
      );
    }
    assert.deepEqual(fs.readdirSync(root, { recursive: true }).sort(), recoveredPaths);
    assert.deepEqual(selected.map(image), selectedImages);
    assert.deepEqual(neighbors.map(image), neighborImages);

    const verify = `import assert from 'node:assert/strict';
    import {verifyWorkspaceHookOwnership} from 'promptopack';
    const input = ${JSON.stringify({ root, target, enabled: true, hooks: [hook] })};
    assert.equal(verifyWorkspaceHookOwnership({...input,wanted:input}).status,'equivalent');`;
    execFileSync(process.execPath, ['--input-type=module', '-e', verify], { cwd: dir, stdio: 'pipe' });
    fs.appendFileSync(
      path.join(pkg, 'dist/layout/adapters', target, 'hooks.js'),
      `\nimport '../${target === 'cursor' ? 'claude' : 'cursor'}/hooks.js';`,
    );
    const program = `import {planWorkspaceHooks} from 'promptopack';planWorkspaceHooks(${JSON.stringify({ root, target, enabled: true, hooks: [hook] })});`;
    assert.throws(
      () => execFileSync(process.execPath, ['--input-type=module', '-e', program], { cwd: dir, stdio: 'pipe' }),
      /ERR_MODULE_NOT_FOUND/,
    );
  });
}

test('Claude hook capabilities require every method for planning, inspection and recovery', (t) => {
  const dir = scratch(t);
  const pkg = path.join(dir, 'node_modules/promptopack');
  fs.mkdirSync(pkg, { recursive: true });
  fs.copyFileSync('package.json', path.join(pkg, 'package.json'));
  fs.cpSync('dist', path.join(pkg, 'dist'), { recursive: true });
  fs.symlinkSync(path.resolve('node_modules'), path.join(pkg, 'node_modules'), 'junction');
  const script = put(
    dir,
    'verify-capabilities.mts',
    `
    import assert from 'node:assert/strict';
    import {readdirSync} from 'node:fs';
    import {planWorkspaceHooks, applyWorkspaceHooks, inspectWorkspaceHookOwnership, recoverWorkspaceHooks} from 'promptopack';
    import {hooks} from './node_modules/promptopack/dist/layout/adapters/claude/hooks.js';
    const input = {root:process.cwd(),target:'claude',enabled:true,hooks:[]};
    const before = readdirSync(input.root,{recursive:true}).sort();
    const operations = [planWorkspaceHooks,applyWorkspaceHooks,inspectWorkspaceHookOwnership,recoverWorkspaceHooks];
    for (const method of ['preferences','preferencePath']) {
      const original = hooks[method];
      delete hooks[method];
      for (const operation of operations) {
        assert.throws(() => operation(input),{name:'TypeError',message:'Hook format does not match descriptor: claude'},method);
      }
      hooks[method] = original;
    }
    assert.deepEqual(readdirSync(input.root,{recursive:true}).sort(),before);
  `,
  );
  execFileSync(process.execPath, [script], { cwd: dir, stdio: 'pipe' });
});
