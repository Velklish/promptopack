import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { put, scratch } from '../support/fixtures.mts';

export const manifest = { schemaVersion: 3, name: 'demo', version: '1.0.0', minCli: '0.3.0' };
export const skill = (name: string, body = 'Example') =>
  `---\nname: ${name}\ndescription: Example skill\n---\n${body}\n`;
export const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Tester',
      '-c',
      'user.email=test@example.org',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'tag.gpgSign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: 'pipe' },
  ).trim();
export function repository(root: string, name: string) {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--initial-branch=main');
  return {
    dir,
    repo: pathToFileURL(dir).href,
    put: (file: string, text: string | Uint8Array) => put(dir, file, text),
    commit(tag?: string) {
      git(dir, 'add', '.');
      git(dir, 'commit', '-m', 'Example');
      if (tag) git(dir, 'tag', '-f', tag);
      return git(dir, 'rev-parse', 'HEAD');
    },
  };
}
export function localTest(t: TestContext) {
  const ci = process.env.CI;
  delete process.env.CI;
  t.after(() => {
    if (ci !== undefined) process.env.CI = ci;
    else delete process.env.CI;
  });
  return realpathSync(scratch(t));
}
