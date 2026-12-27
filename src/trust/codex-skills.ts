import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isMap, parseDocument } from 'yaml';
import { writeAtomic } from '../layout/fs.js';
import { skillTree } from '../layout/skill-tree.js';
import { parseFrontmatter } from '../layout/skills.js';
import { codexOwnerHome } from './codex-paths.js';

function identity(dir: string) {
  const stat = lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || !lstatSync(path.join(dir, 'SKILL.md')).isFile())
    throw Error('Expected a regular skill directory');
  return { path: realpathSync(dir), dev: String(stat.dev), ino: String(stat.ino) };
}
export function codexCopyEvidence(source: string, destination: string) {
  const origin = identity(source),
    copy = identity(destination);
  const tree = skillTree(source, 'source');
  if (origin.path === copy.path || !tree || !isDeepStrictEqual(tree, skillTree(destination)))
    throw Error('Skill copy does not match the source');
  return { version: 1, origin, copy, tree };
}
export function confirmedCodexCopy(source: string, destination: string, receipt: string) {
  try {
    const stat = lstatSync(receipt);
    return (
      stat.isFile() &&
      stat.nlink === 1 &&
      isDeepStrictEqual(JSON.parse(readFileSync(receipt, 'utf8')), codexCopyEvidence(source, destination))
    );
  } catch {
    return false;
  }
}
export function rebindCodexReceipt(source: string, destination: string, receipt: string) {
  const next = codexCopyEvidence(source, destination);
  const stat = lstatSync(receipt, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Unsafe receipt');
    const saved = JSON.parse(readFileSync(receipt, 'utf8'));
    if (!isDeepStrictEqual(saved, { ...next, origin: saved.origin })) throw Error('Unconfirmed skill copy');
  }
  writeAtomic(receipt, JSON.stringify(next) + '\n', { mode: 0o600 });
}

export function skillDirs(dir: string, { symlinks = false } = {}) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() || (symlinks && e.isSymbolicLink()))
    .map((e) => {
      const dirAbs = path.join(dir, e.name);
      const md = path.join(dirAbs, 'SKILL.md');
      return { name: e.name, dirAbs, md, isSkill: existsSync(md) };
    });
}

export function codexPersonalSkillCopies(
  canonicalNames: string[],
  { home = os.homedir(), ownerHome = codexOwnerHome(home), strict = true } = {},
) {
  const names = new Set<unknown>(canonicalNames);
  const copies: { name: unknown; path: string; directory: string; scope: 'user' }[] = [];
  const errors: string[] = [];
  if (!names.size) return { copies, errors };
  for (const dir of new Set([path.join(home, '.agents', 'skills'), path.join(ownerHome, 'skills')])) {
    for (const skill of skillDirs(dir, { symlinks: true }).filter((item) => item.isSkill)) {
      const text = readFileSync(skill.md, 'utf8');
      const header = text.match(/^---\r?\n([\s\S]*?\r?\n)---(?:\r?\n|$)/);
      const doc = parseDocument(header?.[1] ?? '');
      let name: unknown = skill.name;
      if (isMap(doc.contents)) {
        try {
          name =
            (doc.get('name', true) as { toJS(document: unknown): unknown } | undefined)?.toJS(doc) ??
            skill.name;
        } catch {
          /* Validate selected skills below. */
        }
      }
      if (!names.has(name)) continue;
      try {
        parseFrontmatter(text, { source: 'Codex personal skill', file: skill.md });
      } catch (error) {
        if (strict) throw error;
        errors.push((error as Error).message);
        continue;
      }
      copies.push({ name, path: skill.md, directory: dir, scope: 'user' });
    }
  }
  return { copies, errors };
}
