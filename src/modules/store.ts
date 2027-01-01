import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { entry, statOf } from '../delivery/layout-journal.js';
import { sha256, writeAtomic } from '../layout/fs.js';
import { isSha, isTag, type ModuleSourceLockEntry } from './external-skills.js';
import type { ModuleHostPolicy } from './manifest.js';

export function readText(root: string, relative: string) {
  const file = entry(root, relative);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(file) !== file)
    throw Error(`Unsafe file: ${relative}`);
  const bytes = readFileSync(file);
  if (bytes.includes(0)) throw Error(`NUL in ${relative}`);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function git(dir: string, args: string[], auth?: Readonly<Record<string, string>>) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...auth,
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
  };
  // A caller may itself be running inside a Git hook.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR'])
    delete env[key];
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', ...args], {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: 'pipe',
  });
}

function transport(repo: string) {
  if (!repo.startsWith('file:')) return repo;
  const file = fileURLToPath(repo);
  return statOf(file) ? repo : repo.slice(0, -4);
}

function remoteSha(repo: string, ref: string, policy?: ModuleHostPolicy) {
  const tags = isTag(ref) ? [ref, ref.startsWith('v') ? ref.slice(1) : `v${ref}`] : [ref];
  const patterns = tags.flatMap((tag) => [`refs/tags/${tag}^{}`, `refs/tags/${tag}`]);
  if (!isTag(ref)) patterns.push(`refs/heads/${ref}`);
  const rows = git(
    process.cwd(),
    ['ls-remote', '--', transport(repo), ...(ref === 'latest' ? ['refs/tags/*'] : patterns)],
    policy?.resolveGitAuth?.(repo),
  );
  const refs = new Map(
    rows
      .trim()
      .split('\n')
      .map((row) => {
        const [sha, name] = row.split('\t');
        return [name, sha];
      }),
  );
  if (ref === 'latest') {
    const releases = [...refs.keys()].filter((name) => /^refs\/tags\/v?\d+\.\d+\.\d+$/.test(name));
    const [latest] = releases.sort((a, b) =>
      b.replace('tags/v', 'tags/').localeCompare(a.replace('tags/v', 'tags/'), 'en', { numeric: true }),
    );
    if (!latest) throw Error('No stable release tag');
    return refs.get(`${latest}^{}`) ?? refs.get(latest)!;
  }
  for (const pattern of patterns) {
    const sha = refs.get(pattern);
    if (isSha(sha)) return sha;
  }
  throw Error(`Cannot resolve source ref: ${ref}`);
}

const sparse = ['/base.json', '/CHANGELOG.md', '/*/', '!/docs/', '!/cli/', '!/.claude/'];
type Profile = ModuleSourceLockEntry['profile'];

function safeStat(file: string, stat = lstatSync(file)) {
  if (
    (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1)) ||
    realpathSync(file) !== file ||
    (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o022))
  )
    throw Error(`Unsafe store entry: ${file}`);
  return stat;
}

// Normalize only a fresh checkout. A writable entry in a published snapshot is a failure.
function restrictCheckout(file: string) {
  const stat = lstatSync(file);
  if (stat.isSymbolicLink()) return;
  if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1)) throw Error(`Unsafe store entry: ${file}`);
  if (stat.mode & 0o022) chmodSync(file, stat.mode & ~0o022);
  if (stat.isDirectory()) {
    for (const name of readdirSync(file)) restrictCheckout(path.join(file, name));
  }
}

// Compare the physical files to the commit, not the mutable index or its skip-worktree bits.
function verify(dir: string, repo: string, sha: string, profile: Profile) {
  const files = new Set<string>();
  function walk(folder: string, prefix: string) {
    for (const name of readdirSync(folder)) {
      const file = path.join(folder, name);
      const rel = prefix + name;
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) {
        if (rel.startsWith('.git/') || (process.getuid && stat.uid !== process.getuid()))
          throw Error(`Unsafe store entry: ${file}`);
        files.add(rel);
      } else if (safeStat(file, stat).isDirectory()) walk(file, rel + '/');
      else if (!rel.startsWith('.git/')) files.add(rel);
    }
  }
  if (!safeStat(dir).isDirectory() || !safeStat(path.join(dir, '.git')).isDirectory())
    throw Error('Invalid snapshot');
  walk(dir, '');
  if (
    git(dir, ['rev-parse', 'HEAD']).trim() !== sha ||
    git(dir, ['config', '--local', 'remote.origin.url']).trim() !== repo
  )
    throw Error('Snapshot identity mismatch');
  const patterns = statOf(path.join(dir, '.git/info/sparse-checkout'))
    ? readText(dir, '.git/info/sparse-checkout').trim()
    : '';
  if (patterns !== (profile === 'base' ? sparse.join('\n') : '')) throw Error('Snapshot profile mismatch');
  for (const row of git(dir, ['ls-tree', '-rz', sha]).split('\0')) {
    if (!row) continue;
    const [mode, kind, id] = row.slice(0, row.indexOf('\t')).split(' ');
    const rel = row.slice(row.indexOf('\t') + 1);
    if (
      profile === 'base' &&
      (rel.includes('/') ? /^(docs|cli|\.claude)\//.test(rel) : !['base.json', 'CHANGELOG.md'].includes(rel))
    )
      continue;
    if (!files.delete(rel) || kind !== 'blob' || !['100644', '100755', '120000'].includes(mode))
      throw Error(`Invalid snapshot file: ${rel}`);
    const file = path.join(dir, rel);
    const stat = lstatSync(file);
    const link = mode === '120000';
    if (link && !stat.isSymbolicLink()) throw Error(`Changed snapshot file: ${rel}`);
    if (!link && !stat.isFile()) throw Error(`Unsafe store entry: ${file}`);
    const bytes = link ? readlinkSync(file, 'buffer') : readFileSync(file);
    const digest = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (
      digest !== id ||
      (!link && process.platform !== 'win32' && Boolean(stat.mode & 0o111) !== (mode === '100755'))
    )
      throw Error(`Changed snapshot file: ${rel}`);
  }
  if (files.size) throw Error('Unexpected snapshot files');
}

function storeRoot(storeDir: string, repo: string, profile: Profile) {
  if (profile !== 'full' && profile !== 'base') throw Error('Invalid snapshot profile');
  mkdirSync(path.dirname(storeDir), { recursive: true, mode: 0o700 });
  let dir = realpathSync(path.dirname(storeDir));
  for (const name of [path.basename(storeDir), 'sources', sha256(repo.replace(/\.git$/, '')), profile]) {
    dir = path.join(dir, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!safeStat(dir).isDirectory()) throw Error('Invalid store directory');
  }
  return dir;
}

function withStoreLock<T>(root: string, work: () => T) {
  const file = path.join(root, 'writer.lock');
  if (statOf(file) && !safeStat(file).isFile()) throw Error('Invalid store lock');
  const db = new DatabaseSync(file, { timeout: 125000 });
  try {
    db.exec('BEGIN EXCLUSIVE');
    return work();
  } finally {
    db.close();
  }
}

function indexRef(root: string, repo: string, ref: string, sha: string, replay: boolean) {
  const refs = path.join(root, 'refs');
  mkdirSync(refs, { recursive: true, mode: 0o700 });
  const folder = safeStat(refs);
  if (!folder.isDirectory()) throw Error('Invalid store refs directory');
  if (process.getuid && (folder.mode & 0o777) !== 0o700) chmodSync(refs, 0o700);
  const file = path.join(refs, `${sha256(ref)}.json`);
  const receipt = JSON.stringify({ repo, ref, sha, verified: true }) + '\n';
  if (statOf(file)) {
    const stat = safeStat(file);
    if (!stat.isFile()) throw Error('Invalid store ref receipt');
    // Replaying an older lock must not move an existing branch pointer backwards.
    if (replay || ((stat.mode & 0o777) === 0o600 && readFileSync(file, 'utf8') === receipt)) return;
  }
  writeAtomic(file, receipt, { mode: 0o600 });
}

interface SnapshotOptions {
  storeDir?: string;
  policy?: ModuleHostPolicy;
  offlineLocked?: boolean;
}

export function snapshot(
  repo: string,
  ref: string,
  profile: Profile,
  options: SnapshotOptions,
  pinned?: string,
  checkTag = false,
) {
  if (options.offlineLocked && !pinned) throw Error('Missing offline lock');
  const sha = pinned ?? (isSha(ref) ? ref : remoteSha(repo, ref, options.policy));
  if (!isSha(sha) || (isSha(ref) && ref !== sha)) throw Error('Invalid source SHA');
  if (
    pinned &&
    checkTag &&
    !options.offlineLocked &&
    isTag(ref) &&
    remoteSha(repo, ref, options.policy) !== sha
  )
    throw Error(`Moved tag: ${ref}`);
  const root = storeRoot(
    path.resolve(options.storeDir ?? path.join(homedir(), '.agents/store')),
    repo,
    profile,
  );
  const dir = path.join(root, sha);
  return withStoreLock(root, () => {
    if (statOf(dir)) verify(dir, repo, sha, profile);
    else {
      if (options.offlineLocked) throw Error(`Missing offline snapshot: ${sha}`);
      const stage = mkdtempSync(path.join(root, '.stage-'));
      try {
        git(stage, ['init', '--quiet', '--template=', '--object-format=sha1']);
        git(stage, ['remote', 'add', 'origin', repo]);
        git(
          stage,
          ['fetch', '--depth=1', '--no-tags', '--', transport(repo), sha],
          options.policy?.resolveGitAuth?.(repo),
        );
        if (profile === 'base') git(stage, ['sparse-checkout', 'set', '--no-cone', ...sparse]);
        git(stage, ['checkout', '--detach', sha]);
        if (isTag(ref)) git(stage, ['tag', ref, sha]);
        restrictCheckout(stage);
        verify(stage, repo, sha, profile);
        try {
          renameSync(stage, dir);
        } catch (error) {
          if (!statOf(dir)) throw error;
          verify(dir, repo, sha, profile);
        }
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    }
    if (!repo.startsWith('file:'))
      indexRef(root, repo, ref, sha, Boolean(options.offlineLocked || (pinned && !checkTag)));
    return { dir, sha };
  });
}
