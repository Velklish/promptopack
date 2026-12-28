import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sha256 } from '../layout/fs.js';
import { layoutAdapterRegistry } from '../layout/registry.js';
import type { GitExcludeIntentV1 } from './exclude-intent.js';

const isSkillDirectory = (rel: string) =>
  layoutAdapterRegistry
    .list()
    .some(({ skillsDir }) => rel.startsWith(skillsDir + '/') && !rel.slice(skillsDir.length + 1).includes('/'));

type FileImage = { kind: 'file'; hash: string; mode: number };

type LinkImage = { kind: 'link'; target: string };

type DirectoryImage = { kind: 'directory'; hash: string; mode: number; device: string; inode: string };

export type Image = FileImage | LinkImage | DirectoryImage | null;

export type Change = { rel: string; before: Image; after: Image; bytes?: string; backup?: string; tree?: true };

export type Log = {
  version: 1;
  root: string;
  rootId: string;
  id: string;
  changes: Change[];
  undo?: number;
  ready?: true;
  committed?: true;
  hooks: boolean;
  host: boolean;
  exclude?: GitExcludeIntentV1;
};

export function rootIdentity(root: string) {
  const stat = lstatSync(root, { bigint: true });
  if (!stat.isDirectory() || realpathSync(root) !== root) throw Error('Invalid layout root');
  return `${stat.dev}:${stat.ino}`;
}

export const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const HASH = /^[0-9a-f]{64}$/;

export const STORAGE = path.join('.agents', 'layout-transactions');

export const same = isDeepStrictEqual;

const protectedFiles = new Set([
  '.claude/settings.local.json',
  ...layoutAdapterRegistry.list().flatMap(({ hooks }) => (hooks ? [hooks.path] : [])),
]);

const protectedParents = new Set([...protectedFiles].map((file) => path.posix.dirname(file)));

const HOOK_STAGE_DIR = /^\.layout-[a-zA-Z0-9]{6}$/;

export const isHookStagingEntry = (parentRel: string, name: string, fullPath: string) =>
  protectedParents.has(parentRel) && HOOK_STAGE_DIR.test(name) && Boolean(statOf(fullPath)?.isDirectory());

export const statOf = (file: string) => lstatSync(file, { throwIfNoEntry: false });

export function pathParts(rel: string) {
  const parts = rel.split('/');
  if (
    parts.some((part) => !part || part === '.' || part === '..' || /[\\:\0]/.test(part)) ||
    path.isAbsolute(rel)
  ) {
    throw new Error('Invalid layout journal path');
  }
  return parts;
}

export function entry(root: string, rel: string) {
  const parts = pathParts(rel);
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    const stat = statOf(parent);
    if (stat && !stat.isDirectory()) throw new Error(`Invalid layout parent: ${rel}`);
  }
  return path.join(root, ...parts);
}

function directoryHash(dir: string): string {
  const digest = createHash('sha256');
  for (const name of readdirSync(dir).sort()) {
    const image = snapshot(path.join(dir, name));
    digest.update(JSON.stringify([name, image]));
  }
  return digest.digest('hex');
}

export function snapshot(file: string): Image {
  const stat = lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (!stat) return null;
  if (stat.isSymbolicLink()) return { kind: 'link', target: readlinkSync(file) };
  if (stat.isDirectory())
    return {
      kind: 'directory',
      hash: directoryHash(file),
      mode: Number(stat.mode & 0o7777n),
      device: String(stat.dev),
      inode: String(stat.ino),
    };
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error(`Not a regular layout file: ${file}`);
  return { kind: 'file', hash: sha256(readFileSync(file)), mode: Number(stat.mode & 0o7777n) };
}

export function layoutFileDigest(root: string, rel: string) {
  const file = targetFile(root, rel);
  const image = snapshot(file);
  if (image === null) return null;
  if (image.kind !== 'file') throw new Error(`Expected a regular layout file: ${file}`);
  return `${image.mode}:${image.hash}`;
}

export function removeEmptyOutputParents(root: string, parent: string) {
  for (let dir = parent; dir !== root && dir !== path.join(root, '.agents'); dir = path.dirname(dir)) {
    try {
      if (
        !statOf(dir)?.isDirectory() ||
        realpathSync(dir) !== path.join(realpathSync(root), path.relative(root, dir))
      )
        break;
      rmdirSync(dir);
    } catch {
      break;
    }
  }
}

export function atomicWrite(
  file: string,
  bytes: string | Uint8Array,
  mode: number,
  staging: string,
  tempName = '.pending',
) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(staging, tempName);
  try {
    writeFileSync(temporary, bytes, { mode, flag: 'wx', flush: true });
    if (process.platform !== 'win32') chmodSync(temporary, mode);
    renameSync(temporary, file);
  } finally {
    if (statOf(temporary)) unlinkSync(temporary);
  }
}

export function location(root: string, id: string) {
  if (!ID.test(id)) throw new Error('Invalid layout operation id');
  return entry(root, `${STORAGE.split(path.sep).join('/')}/${id}/journal.json`);
}

export function validateLayoutPath(rel: string, allowParent = false) {
  const checkoutOnly = /^(?:\.(?:agents|claude|codex|cursor|opencode)(?:\/|$)|\.mcp\.json$|opencode\.json$)/;
  if (
    (!allowParent && !rel.includes('/') && !['.mcp.json', 'opencode.json'].includes(rel)) ||
    !checkoutOnly.test(rel) ||
    rel === '.agents/layout-transactions' ||
    rel.startsWith('.agents/layout-transactions/') ||
    rel === '.agents/promptopack' ||
    rel.startsWith('.agents/promptopack/') ||
    protectedFiles.has(rel)
  ) {
    throw new Error('Path outside the writable layout');
  }
  pathParts(rel);
}

export function targetFile(root: string, rel: string, allowParent = false) {
  validateLayoutPath(rel, allowParent);
  return entry(root, rel);
}

function validImage(value: unknown): value is Image {
  if (value === null) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const i = value as Record<string, unknown>;
  if (i.kind === 'file')
    return (
      Object.keys(i).length === 3 &&
      typeof i.hash === 'string' &&
      HASH.test(i.hash) &&
      typeof i.mode === 'number' &&
      Number.isInteger(i.mode) &&
      i.mode >= 0 &&
      i.mode <= 0o7777
    );
  if (i.kind === 'link')
    return (
      Object.keys(i).length === 2 && typeof i.target === 'string' && !!i.target && !i.target.includes('\0')
    );
  return (
    i.kind === 'directory' &&
    Object.keys(i).length === 5 &&
    typeof i.hash === 'string' &&
    HASH.test(i.hash) &&
    typeof i.mode === 'number' &&
    Number.isInteger(i.mode) &&
    i.mode >= 0 &&
    i.mode <= 0o7777 &&
    typeof i.device === 'string' &&
    /^\d+$/.test(i.device) &&
    typeof i.inode === 'string' &&
    /^\d+$/.test(i.inode)
  );
}

export function validSkillTreeChange({ rel, before, after }: Change) {
  return (
    isSkillDirectory(rel) &&
    ((before === null && after?.kind === 'directory') || (before?.kind === 'directory' && after === null))
  );
}

export function readLog(root: string, id: string, file: string): Log {
  if (snapshot(file)?.kind !== 'file') throw Error('Invalid layout journal');
  const record = JSON.parse(readFileSync(file, 'utf8')) as Log;
  if (
    record.version !== 1 ||
    record.root !== root ||
    record.rootId !== rootIdentity(root) ||
    typeof record.hooks !== 'boolean' ||
    typeof record.host !== 'boolean' ||
    (record.committed !== undefined &&
      (record.committed !== true || !record.ready || record.hooks || record.undo !== undefined)) ||
    record.id !== id ||
    !Array.isArray(record.changes) ||
    (record.ready !== undefined && record.ready !== true) ||
    (record.undo !== undefined &&
      (!Number.isSafeInteger(record.undo) || record.undo < 0 || record.undo > record.changes.length))
  ) {
    throw new Error('Journal belongs to a different operation or unavailable directory');
  }
  for (const [index, row] of record.changes.entries()) {
    if (
      !row ||
      typeof row.rel !== 'string' ||
      !validImage(row.before) ||
      !validImage(row.after) ||
      (row.after?.kind === 'directory' && row.before !== null) ||
      (row.tree !== undefined && (row.tree !== true || !validSkillTreeChange(row))) ||
      row.backup !== (row.before?.kind === 'directory' ? `old-${index}` : undefined) ||
      (row.before?.kind === 'file' &&
        (typeof row.bytes !== 'string' || sha256(Buffer.from(row.bytes, 'base64')) !== row.before.hash))
    ) {
      throw new Error('Corrupt operation snapshot');
    }
    validateLayoutPath(row.rel, row.after?.kind === 'directory' || row.before?.kind === 'directory');
  }
  return record;
}

export function assertPostimages(root: string, changes: readonly Pick<Change, 'rel' | 'after' | 'tree'>[]) {
  const final = new Map<string, (typeof changes)[number]>();
  for (const change of changes) {
    const { rel } = change;
    for (const previous of final.keys()) if (previous.startsWith(rel + '/')) final.delete(previous);
    final.set(rel, change);
  }
  for (const { rel, after, tree } of final.values()) {
    const file = targetFile(root, rel, after?.kind === 'directory');
    const current = snapshot(file);
    const matches =
      !tree && after?.kind === 'directory' && current?.kind === 'directory'
        ? same({ ...current, hash: after.hash }, after) &&
          readdirSync(file).every((name) => {
            const child = `${rel}/${name}`;
            // The public hook journal validates the native documents and temporary .layout-* staging dirs.
            return (
              final.get(child)?.after != null ||
              protectedFiles.has(child) ||
              isHookStagingEntry(rel, name, path.join(file, name))
            );
          })
        : same(current, after);
    if (!matches) throw new Error(`Layout changed after staging: ${rel}`);
  }
}

export function layoutReconciliationProof(rootInput: string, operationId: string) {
  const root = realpathSync(rootInput);
  const journal = location(root, operationId);
  const log = readLog(root, operationId, journal);
  if (!log.ready || log.undo !== undefined) throw new Error('Layout is not ready for confirmation');
  assertPostimages(root, log.changes);
  return sha256(readFileSync(journal));
}

export function placeLink(file: string, target: string, staging: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = path.join(staging, '.pending');
  try {
    symlinkSync(target, temporary, process.platform === 'win32' ? 'junction' : 'dir');
    renameSync(temporary, file);
  } finally {
    if (statOf(temporary)) unlinkSync(temporary);
  }
}

export function writeImage(file: string, row: Change, staging: string) {
  if (row.before?.kind === 'file')
    atomicWrite(file, Buffer.from(row.bytes!, 'base64'), row.before.mode, staging);
  else if (row.before?.kind === 'link') placeLink(file, row.before.target, staging);
  else if (statOf(file)?.isDirectory()) rmdirSync(file);
  else if (statOf(file)) unlinkSync(file);
}
