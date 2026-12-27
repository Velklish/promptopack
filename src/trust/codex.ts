import { isUtf8 } from 'node:buffer';
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeAtomic } from '../layout/fs.js';
import { parseCodexMcpConfig } from '../layout/user-scope-mcp.js';
import { codexOwnerHome, codexProjectKey, codexUserConfigFile } from './codex-paths.js';
import { isTable, plain, rewriteSectionTrust } from './toml-edit.js';

export { grantGrokTrust } from './grok.js';

type TrustStatus = 'applied' | 'already' | 'not-required' | 'unsupported';

export type TrustOutcome = {
  harness: string;
  label: string;
  status: TrustStatus;
  detail: string;
  file?: string;
  backup?: string;
};

const TRUST_LOCK_TIMEOUT_MS = 5_000;

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withTrustLock<T>(file: string, work: () => T): T {
  mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const deadline = Date.now() + TRUST_LOCK_TIMEOUT_MS;
  let fd: number | null = null;
  try {
    for (;;) {
      try {
        fd = openSync(lock, 'wx', 0o600);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (Date.now() >= deadline)
          throw new Error(`Trust lock timeout (ms): ${lock} / ${TRUST_LOCK_TIMEOUT_MS}`);
        sleepSync(25);
      }
    }
    writeFileSync(fd, `${process.pid}\n`);
    return work();
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } finally {
        try {
          unlinkSync(lock);
        } catch {
          /* Already unlocked. */
        }
      }
    }
  }
}

function regularConfigStat(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Expected regular settings file: ${file}`);
  return stat;
}

function writeBackupExclusive(file: string, bytes: Buffer, mode: number) {
  for (let i = 0; ; i += 1) {
    const candidate = i === 0 ? `${file}.bak` : `${file}.bak.${i}`;
    let fd: number;
    try {
      fd = openSync(candidate, 'wx', mode);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    try {
      try {
        writeFileSync(fd, bytes);
        chmodSync(candidate, mode);
      } finally {
        closeSync(fd);
      }
      return candidate;
    } catch (error) {
      try {
        unlinkSync(candidate);
      } catch {
        /* No partial backup to remove. */
      }
      throw error;
    }
  }
}

function exactTrusted(doc: Record<string, unknown>, key: string) {
  return isTable(doc.projects) && isTable(doc.projects[key]) && doc.projects[key].trust_level === 'trusted';
}

export function grantCodexTrust(
  target: string,
  { env = process.env, beforeRename }: { env?: NodeJS.ProcessEnv; beforeRename?: () => void } = {},
): TrustOutcome {
  const key = codexProjectKey(target);
  const file = codexUserConfigFile(codexOwnerHome(undefined, env));
  const label = 'Codex';
  regularConfigStat(file);
  return withTrustLock(file, () => {
    const stat = regularConfigStat(file);
    const previous = stat ? readFileSync(file) : null;
    if (previous && !isUtf8(previous)) throw new Error(`Expected UTF-8 TOML: ${file}`);
    const original = previous ? previous.toString('utf8') : '';
    const originalDoc = original.trim() ? parseCodexMcpConfig(original) : {};
    if (exactTrusted(originalDoc, key))
      return {
        harness: 'codex',
        label,
        status: 'already' as const,
        detail: `Project already trusted: ${key} / ${file}`,
        file,
      };
    const updated = rewriteSectionTrust(original, key);
    const updatedDoc = parseCodexMcpConfig(updated);
    if (!exactTrusted(updatedDoc, key)) throw new Error(`Could not verify project trust: ${key} / ${file}`);
    const expected = plain(originalDoc) as Record<string, unknown>;
    const projects = isTable(expected.projects) ? (expected.projects as Record<string, unknown>) : {};
    const entry = isTable(projects[key]) ? (projects[key] as Record<string, unknown>) : {};
    expected.projects = { ...projects, [key]: { ...entry, trust_level: 'trusted' } };
    if (!isDeepStrictEqual(plain(updatedDoc), expected))
      throw new Error(`Trust edit changed unrelated entries: ${file} / ${key}`);
    let backup: string | undefined;
    writeAtomic(file, updated, {
      mode: stat ? stat.mode & 0o777 : 0o600,
      beforeRename: () => {
        beforeRename?.();
        const current = lstatSync(file, { throwIfNoEntry: false });
        if (!previous) {
          if (current) throw new Error(`Settings appeared while editing: ${file}`);
        } else {
          if (!current) throw new Error(`Settings disappeared while editing: ${file}`);
          if (
            !current.isFile() ||
            current.nlink !== 1 ||
            current.dev !== stat?.dev ||
            current.ino !== stat.ino ||
            current.mode !== stat.mode
          )
            throw new Error(`Settings replaced by non-file: ${file}`);
          if (!readFileSync(file).equals(previous)) throw new Error(`External edit preserved: ${file}`);
        }
        if (previous && stat) backup = writeBackupExclusive(file, previous, stat.mode & 0o777);
      },
    });
    return {
      harness: 'codex',
      label,
      status: 'applied' as const,
      detail: `Project trusted: ${key} / ${file}`,
      file,
      ...(backup ? { backup } : {}),
    };
  });
}
