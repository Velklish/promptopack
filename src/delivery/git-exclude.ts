import { execFileSync } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../layout/fs.js';
import type { GitExcludeIntentChange, GitExcludeIntentDelta, GitExcludeIntentRule } from './exclude-intent.js';

export const LOCAL_GIT_ENV = [
  'GIT_DIR',
  'GIT_INDEX_FILE',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
];
export const GIT_LOCAL_TIMEOUT_MS = 10000,
  GIT_MAX_OUTPUT = 8 * 1024 * 1024;
export type GitExcludeRule = GitExcludeIntentRule;
const marker = (rule: GitExcludeRule) => `# promptopack:${rule.key}`;
function location(checkout: string) {
  const env = { ...process.env };
  for (const key of LOCAL_GIT_ENV) delete env[key];
  const root = realpathSync(checkout);
  const [top, common] = execFileSync(
    'git',
    ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'],
    { cwd: root, env, encoding: 'utf8', timeout: GIT_LOCAL_TIMEOUT_MS },
  )
    .trimEnd()
    .split(/\r?\n/);
  if (
    root !== realpathSync(top) ||
    (!lstatSync(path.join(root, '.git')).isDirectory() && !lstatSync(path.join(root, '.git')).isFile())
  )
    throw Error('Expected Git root');
  const info = path.join(realpathSync(common), 'info');
  const stat = lstatSync(info, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw Error('Unsafe Git info directory');
  return path.join(info, 'exclude');
}
function read(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return '';
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Unsafe Git exclude file');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
}
function state(lines: string[], rule: GitExcludeRule): 'owned' | 'absent' | 'foreign' {
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(rule.key) || !/^\/[^\0\r\n]+$/.test(rule.pattern))
    throw Error('Invalid exclude rule');
  const index = lines.indexOf(marker(rule));
  if (index < 0) return lines.includes(rule.pattern) ? 'foreign' : 'absent';
  if (lines.lastIndexOf(marker(rule)) !== index || lines[index + 1] !== rule.pattern)
    throw Error(`Edited exclude rule: ${rule.key}`);
  return 'owned';
}
export function inspectGitExclude(checkout: string, rules: readonly GitExcludeRule[]) {
  try {
    const file = location(checkout),
      lines = read(file).split(/\r?\n/);
    return { status: 'ok', file, rules: rules.map((rule) => ({ rule, before: state(lines, rule) })) } as const;
  } catch (error) {
    return { status: 'refused', code: 'unsafe-exclude', reason: String(error) } as const;
  }
}
export function applyGitExcludeChanges(
  checkout: string,
  changes: readonly GitExcludeIntentChange[],
  record?: (deltas: GitExcludeIntentDelta[]) => void,
) {
  const file = location(checkout),
    lock = file + '.lock';
  mkdirSync(path.dirname(file), { recursive: true });
  const fd = openSync(lock, 'wx', 0o600);
  try {
    const original = read(file),
      lines = original.split(/\r?\n/);
    const deltas: GitExcludeIntentDelta[] = [];
    for (const { rule, expected, action } of changes) {
      const before = state(lines, rule);
      if (before !== expected) throw Error(`Stale exclude plan: ${rule.key}`);
      if (before === 'absent' && action === 'ensure') {
        if (lines.at(-1) === '') lines.pop();
        lines.push(marker(rule), rule.pattern, '');
        deltas.push({ key: rule.key, before, after: 'owned' });
      } else if (before === 'owned' && action === 'remove') {
        lines.splice(lines.indexOf(marker(rule)), 2);
        deltas.push({ key: rule.key, before, after: 'absent' });
      }
    }
    if (deltas.length)
      writeAtomic(file, lines.join(original.includes('\r\n') ? '\r\n' : '\n'), {
        mode: lstatSync(file, { throwIfNoEntry: false })?.mode ?? 0o600,
        beforeRename() {
          record?.(deltas);
          if (location(checkout) !== file || read(file) !== original) throw Error('Git exclude changed');
        },
      });
    return deltas;
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}
