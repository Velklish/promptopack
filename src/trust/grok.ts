import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { readMcpConfigText } from '../layout/user-scope-mcp.js';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import { object as isRecord } from '../layout/mcp.js';
import { codexProjectKey } from './codex-paths.js';
import { type TrustOutcome } from './codex.js';
import { isTable } from './toml-edit.js';

export function grokHome(env: Readonly<NodeJS.ProcessEnv> = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.resolve(env.GROK_HOME || path.join(home, '.grok'));
}

function grokTrustState(
  file: string,
  key: string,
): { state: 'trusted' | 'absent' | 'invalid'; error?: string } {
  try {
    const text = readMcpConfigText(file);
    if (text === null) return { state: 'absent' };
    const doc = parse(text);
    return isTable(doc.folders) && isTable(doc.folders[key]) && doc.folders[key].trusted === true
      ? { state: 'trusted' }
      : { state: 'absent' };
  } catch (error) {
    return { state: 'invalid', error: error instanceof Error ? error.message : String(error) };
  }
}

export function grantGrokTrust(
  target: string,
  { env = process.env }: { env?: NodeJS.ProcessEnv } = {},
): TrustOutcome {
  const key = codexProjectKey(target);
  const label = 'Grok Build';
  const file = path.join(grokHome(env), 'trusted_folders.toml');
  const before = grokTrustState(file, key);
  if (before.state === 'trusted')
    return {
      harness: 'grok',
      label,
      status: 'already',
      detail: `Folder already trusted: ${key} / ${file}`,
      file,
    };
  if (before.state === 'invalid')
    return {
      harness: 'grok',
      label,
      status: 'unsupported',
      detail: `Cannot parse folder trust: ${file} / ${before.error}`,
    };
  const binary = process.platform === 'win32' ? 'grok.exe' : 'grok';
  const found = (env.PATH ?? '')
    .split(path.delimiter)
    .filter((dir) => path.isAbsolute(dir))
    .map((dir) => path.join(dir, binary))
    .find(
      (file) =>
        existsSync(file) && !file.startsWith(key + path.sep) && !realpathSync(file).startsWith(key + path.sep),
    );
  if (!found)
    return {
      harness: 'grok',
      label,
      status: 'unsupported',
      detail: `Grok binary required to grant trust: ${file}`,
    };
  const result = spawnSync(found, ['--trust', 'inspect', '--json'], {
    cwd: key,
    env,
    encoding: 'utf8',
    timeout: 30_000,
    killSignal: 'SIGKILL',
    maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0)
    return {
      harness: 'grok',
      label,
      status: 'unsupported',
      detail: `Grok declined trust: ${result.error?.message ?? result.status}`,
    };
  const after = grokTrustState(file, key);
  if (after.state === 'invalid')
    return {
      harness: 'grok',
      label,
      status: 'unsupported',
      detail: `Cannot verify Grok settings: ${file} / ${after.error}`,
    };
  if (after.state !== 'trusted')
    return {
      harness: 'grok',
      label,
      status: 'unsupported',
      detail: `Grok did not confirm trust: ${file} / ${key}`,
    };
  return { harness: 'grok', label, status: 'applied', detail: `Folder trust applied: ${key} / ${file}`, file };
}
export function grokPaths(env = process.env) {
  const owner = env.HOME || env.USERPROFILE || os.homedir();
  const explicit = !!env.GROK_HOME && path.isAbsolute(env.GROK_HOME);
  const home = explicit ? env.GROK_HOME! : path.join(owner, '.grok');
  return {
    owner,
    explicit,
    home,
    config: path.join(home, 'config.toml'),
    trustedFolders: path.join(home, 'trusted_folders.toml'),
  };
}

export function isUnifiedGrokPresent(env = process.env, probeEnv = env) {
  const { owner, explicit, home, config, trustedFolders } = grokPaths(env);
  if (!env.HOME && !env.USERPROFILE && !explicit && env !== process.env && !env.PATH) return false;
  if (existsSync(config) || existsSync(trustedFolders) || (explicit && existsSync(home))) return true;
  if (env.GROK_HOME === '') return false;
  const loginHome = os.userInfo().homedir;
  const dirs = [
    ...(probeEnv.PATH ?? '').split(path.delimiter),
    path.join(home, 'bin'),
    path.join(owner, '.grok/bin'),
    path.join(owner, '.local/bin'),
  ];
  return dirs.some((dir) => {
    if (!path.isAbsolute(dir)) return false;
    const file = path.join(dir, process.platform === 'win32' ? 'grok.exe' : 'grok');
    if (
      owner !== loginHome &&
      dir.startsWith(loginHome + path.sep) &&
      !dir.startsWith(owner + path.sep) &&
      !dir.startsWith(home + path.sep)
    )
      return false;
    try {
      const stat = statSync(file);
      return stat.isFile() && (process.platform === 'win32' || (stat.mode & 0o111) !== 0);
    } catch {
      return false;
    }
  });
}

export function readGrokTrustedFolders(file: string) {
  try {
    const { folders } = parse(readMcpConfigText(file) ?? '');
    return { folders: isRecord(folders) ? folders : {}, unreadable: false };
  } catch (error) {
    return { folders: {}, unreadable: (error as NodeJS.ErrnoException).code !== 'ENOENT' };
  }
}

function physical(dir: string) {
  return existsSync(dir) ? realpathSync(dir) : path.resolve(dir);
}

function repository(target: string) {
  const start = physical(target);
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) return dir;
    if (dir === path.dirname(dir)) return start;
  }
}

type State = 'trusted' | 'denied' | 'required' | 'unreadable';
export function grokProjectTrust(
  doc: ReturnType<typeof readGrokTrustedFolders>,
  targetRoot: string,
  { env = process.env, gitEnv = env }: { env?: NodeJS.ProcessEnv; gitEnv?: NodeJS.ProcessEnv } = {},
) {
  const repoKey = repository(targetRoot);
  const result = (trustState: State, inheritedFrom?: string) => ({
    repoKey,
    trustState,
    inheritedFrom,
    explicitlyDenied: trustState === 'denied',
  });
  if (repoKey === physical(grokPaths(env).owner) || path.dirname(repoKey) === repoKey) return result('trusted');
  if (doc.unreadable) return result('unreadable');
  const folders: Record<string, unknown> = doc.folders;
  const lookup = (key: string) => {
    const name = Object.hasOwn(folders, key)
      ? key
      : Object.keys(folders).find((k) => k.replace(/\/+$/, '') === key);
    if (!name) return;
    const entry = folders[name];
    const trusted = isRecord(entry) ? entry.trusted : undefined;
    return result(
      trusted === true ? 'trusted' : trusted === false ? 'denied' : 'required',
      key === repoKey ? undefined : key,
    );
  };
  const direct = lookup(repoKey);
  if (direct) return direct;
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    env: gitEnv,
    cwd: repoKey,
    timeout: 5000,
    encoding: 'utf8',
  });
  const common = git.status === 0 ? git.stdout.trimEnd() : '';
  const primary = path.basename(common) === '.git' ? path.dirname(common) : null;
  return (primary && lookup(primary)) || result('required');
}
