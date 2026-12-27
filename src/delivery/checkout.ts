import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { GIT_LOCAL_TIMEOUT_MS, GIT_MAX_OUTPUT, inspectGitExclude, LOCAL_GIT_ENV } from './git-exclude.js';
import { statOf } from './layout-journal.js';

export type GitCheckoutInfo = {
  checkout: string;
  rootIdentity: { dev: string; ino: string };
  gitCommonDir: string;
  excludeFile: string;
};

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of LOCAL_GIT_ENV) delete env[key];
  return env;
}

export function isGitCheckout(rootInput: string) {
  try {
    const root = realpathSync(rootInput);
    return Boolean(lstatSync(path.join(root, '.git'), { throwIfNoEntry: false }));
  } catch {
    return false;
  }
}

export async function inspectGitCheckout(checkoutInput: string): Promise<GitCheckoutInfo> {
  const checkout = realpathSync(checkoutInput);
  const rootStat = statSync(checkout, { bigint: true });
  if (!rootStat.isDirectory()) throw new Error(`Expected checkout directory: ${checkout}`);
  const rootIdentity = { dev: String(rootStat.dev), ino: String(rootStat.ino) };
  const dotGit = lstatSync(path.join(checkout, '.git'), { throwIfNoEntry: false });
  if (!dotGit || dotGit.isSymbolicLink()) {
    throw new Error(`Unsafe checkout root: ${checkout}`);
  }
  const git = spawnSync(
    'git',
    [
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-common-dir',
      '--git-path',
      'info/exclude',
    ],
    {
      cwd: checkout,
      env: cleanGitEnv(),
      encoding: 'utf8',
      timeout: GIT_LOCAL_TIMEOUT_MS,
      maxBuffer: GIT_MAX_OUTPUT,
      killSignal: 'SIGKILL',
    },
  );
  if (git.error || git.status !== 0) {
    throw new Error(
      `Git checkout or common exclude file unavailable: ${git.error?.message || git.stderr?.trim() || checkout}`,
    );
  }
  const lines = git.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
  const [top, commonDir, excludePath] = lines;
  if (
    lines.length !== 3 ||
    realpathSync(top) !== checkout ||
    !path.isAbsolute(commonDir) ||
    !path.isAbsolute(excludePath) ||
    path.normalize(excludePath) !== path.join(commonDir, 'info', 'exclude')
  ) {
    throw new Error(`Unsafe Git exclude path: ${checkout}`);
  }
  const inspected = await inspectGitExclude(checkout, []);
  if (inspected.status === 'refused') {
    throw new Error(`Git exclude unavailable: ${inspected.code} / ${inspected.reason}`);
  }
  return {
    checkout,
    rootIdentity,
    gitCommonDir: realpathSync(commonDir),
    excludeFile: inspected.file,
  };
}

function normalizeVerifyRelPaths(relPaths: readonly string[]) {
  const unique = new Set<string>();
  for (const raw of relPaths) {
    const trimmed = raw.replace(/^\/+/, '');
    if (trimmed) unique.add(trimmed);
  }
  return [...unique];
}

export function assertPathsNotTracked(checkoutInput: string, relPaths: readonly string[]) {
  const paths = normalizeVerifyRelPaths(relPaths.map((p) => p.replace(/\/+$/, '')));
  if (!paths.length) return;
  const checkout = realpathSync(checkoutInput);
  const res = spawnSync('git', ['ls-files', '-z', '--', ...paths], {
    cwd: checkout,
    env: cleanGitEnv(),
    encoding: 'utf8',
    timeout: GIT_LOCAL_TIMEOUT_MS,
    maxBuffer: GIT_MAX_OUTPUT,
    killSignal: 'SIGKILL',
  });
  if (res.error || res.status !== 0) {
    throw new Error(`Cannot check tracked files: ${res.error?.message || res.stderr?.trim() || checkout}`);
  }
  const tracked = res.stdout.split('\0').filter(Boolean);
  if (tracked.length) {
    throw new Error(`Local outputs cannot be tracked: ${tracked.join(', ')}`);
  }
}

export function assertPathsIgnored(checkoutInput: string, relPaths: readonly string[]) {
  const normalized = normalizeVerifyRelPaths(relPaths);
  if (!normalized.length) return;
  const checkout = realpathSync(checkoutInput);
  const checkPaths = normalized.map((rel) => {
    const plain = rel.replace(/\/+$/, '');
    const st = statOf(path.join(checkout, plain));
    return st?.isSymbolicLink() ? plain : rel;
  });
  const env = cleanGitEnv();
  const plainRes = spawnSync('git', ['check-ignore', '--no-index', '-z', '--stdin'], {
    cwd: checkout,
    env,
    input: `${checkPaths.join('\0')}\0`,
    encoding: 'utf8',
    timeout: GIT_LOCAL_TIMEOUT_MS,
    maxBuffer: GIT_MAX_OUTPUT,
    killSignal: 'SIGKILL',
  });
  if (plainRes.error || (plainRes.status !== 0 && plainRes.status !== 1)) {
    throw new Error(
      `Cannot check ignored paths: ${plainRes.error?.message || plainRes.stderr?.trim() || checkout}`,
    );
  }
  const ignoredSet = new Set(plainRes.stdout.split('\0').filter(Boolean));
  const unignored = checkPaths.filter((rel) => !ignoredSet.has(rel));
  if (unignored.length) {
    const verbose = spawnSync('git', ['check-ignore', '--no-index', '-v', '-z', '--stdin'], {
      cwd: checkout,
      env,
      input: `${unignored.join('\0')}\0`,
      encoding: 'utf8',
      timeout: GIT_LOCAL_TIMEOUT_MS,
      maxBuffer: GIT_MAX_OUTPUT,
      killSignal: 'SIGKILL',
    });
    const parts = verbose.stdout.split('\0');
    const reasons: string[] = [];
    for (let i = 0; i + 3 < parts.length; i += 4) {
      if (parts[i + 2].startsWith('!'))
        reasons.push(`Overridden by: ${parts[i + 3]} / ${parts[i]} / ${parts[i + 1]} / ${parts[i + 2]}`);
    }
    throw new Error(
      `Local outputs are not ignored: ${reasons.length ? reasons.join('; ') : unignored.join(', ')}`,
    );
  }
  const existing = [...new Set(checkPaths.map((rel) => rel.replace(/\/+$/, '')))].filter((rel) =>
    Boolean(statOf(path.join(checkout, rel))),
  );
  if (existing.length) {
    const statusRes = spawnSync(
      'git',
      ['status', '--porcelain', '--untracked-files=all', '-z', '--', ...existing],
      {
        cwd: checkout,
        env,
        encoding: 'utf8',
        timeout: GIT_LOCAL_TIMEOUT_MS,
        maxBuffer: GIT_MAX_OUTPUT,
        killSignal: 'SIGKILL',
      },
    );
    if (statusRes.error || statusRes.status !== 0) {
      throw new Error(
        `Cannot check Git status: ${statusRes.error?.message || statusRes.stderr?.trim() || checkout}`,
      );
    }
    const dirty = statusRes.stdout.split('\0').filter(Boolean);
    if (dirty.length) {
      throw new Error(`Local outputs visible in Git status: ${dirty.join(', ')}`);
    }
  }
}
