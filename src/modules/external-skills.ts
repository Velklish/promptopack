import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { object } from '../layout/mcp.js';
import { fields } from '../layout/stdio.js';
import type { ModuleHostPolicy } from './manifest.js';

export interface ExternalSkillSource {
  readonly repo: string;
  readonly ref: string;
  readonly path: string;
  readonly skills?: readonly string[];
  readonly exclude?: readonly string[];
}

export interface ExternalSkillLockEntry extends ExternalSkillSource {
  readonly resolvedSha: string;
}

export interface ModuleSourceLockEntry {
  readonly name: string;
  readonly repo: string;
  readonly ref: string;
  readonly moduleSha: string;
  readonly profile: 'full' | 'base';
  readonly externalSkills: readonly ExternalSkillLockEntry[];
}

export type ExternalSourceLockMap = Readonly<Record<string, ModuleSourceLockEntry>>;
export type ResolvedExternalSkillEntry = ExternalSkillSource &
  (
    | { readonly status: 'external-unverified'; readonly dir?: undefined }
    | { readonly status: 'resolved'; readonly dir: string; readonly resolvedSha?: string }
  );

export const isSha = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
export const isName = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9._-]*$/i.test(value);
export const isTag = (ref: string) => /^v?\d+\.\d+\.\d+(?:-[a-z0-9][a-z0-9.-]*)?$/i.test(ref);

export function canonicalRepo(value: unknown, policy: ModuleHostPolicy = {}) {
  if (typeof value !== 'string' || /[\s\\?#|\0]/.test(value) || !URL.canParse(value))
    throw Error('Invalid repository URL');
  const url = new URL(value);
  if (
    !['https:', 'ssh:', 'file:'].includes(url.protocol) ||
    url.password ||
    (url.username && url.protocol !== 'ssh:') ||
    !url.pathname.replace(/\/+$/, '')
  )
    throw Error('Invalid repository URL');
  if (
    policy.allowedRepoOrigins &&
    !policy.allowedRepoOrigins.some((origin) => {
      const allowed = new URL(origin);
      return url.protocol === allowed.protocol && url.host === allowed.host && allowed.pathname === '/';
    })
  )
    throw Error('Repository origin not allowed');
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\.git$/, '') + '.git';
  return url.href;
}

export function sourceRef(value: unknown) {
  if (typeof value !== 'string' || !/^\w[\w./+-]*$/.test(value) || value.includes('..') || value.endsWith('/'))
    throw Error('Invalid source ref');
  return value;
}

function names(value: unknown, field: string) {
  if (!Array.isArray(value)) throw Error(`Invalid externalSkills.${field}`);
  return value.map((item) => {
    if (typeof item !== 'string' || !isName(item.trim())) throw Error(`Invalid externalSkills.${field}`);
    return item.trim();
  });
}

export function externalSkill(value: unknown, policy: ModuleHostPolicy): ExternalSkillSource {
  const raw = fields(value, 'externalSkills', ['repo', 'ref', 'path', 'skills', 'exclude']);
  const rel = typeof raw.path === 'string' ? raw.path.trim().replaceAll('\\', '/') : '';
  if (!rel || rel.startsWith('/') || /[:\0]/.test(rel) || rel.split('/').includes('..'))
    throw Error('Invalid externalSkills.path');
  const normalized = path.posix.normalize(rel).replace(/\/$/, '');
  return {
    repo: canonicalRepo(raw.repo, policy),
    ref: sourceRef(typeof raw.ref === 'string' ? raw.ref.trim() : raw.ref),
    path: normalized === '.' ? '' : normalized,
    ...(raw.skills !== undefined && { skills: names(raw.skills, 'skills') }),
    ...(raw.exclude !== undefined && { exclude: names(raw.exclude, 'exclude') }),
  };
}

export function lockedModule(
  source: Pick<ModuleSourceLockEntry, 'name' | 'repo' | 'ref' | 'profile'>,
  lock?: ExternalSourceLockMap,
) {
  const key = `${source.name}@${source.ref}`;
  if (lock === undefined) return;
  if (!object(lock) || !Object.hasOwn(lock, key)) throw Error(`Missing module lock: ${key}`);
  const entry = lock[key];
  if (
    !object(entry) ||
    !isSha(entry.moduleSha) ||
    !Array.isArray(entry.externalSkills) ||
    entry.name !== source.name ||
    entry.repo !== source.repo ||
    entry.ref !== source.ref ||
    entry.profile !== source.profile ||
    (isSha(source.ref) && source.ref !== entry.moduleSha)
  )
    throw Error(`Invalid module lock: ${key}`);
  return entry;
}

export function checkExternalLock(sources: readonly ExternalSkillSource[], lock: ModuleSourceLockEntry) {
  const entries = lock.externalSkills;
  if (
    entries.length !== sources.length ||
    sources.some((source, i) => {
      const entry = entries[i];
      return (
        !object(entry) ||
        !isSha(entry.resolvedSha) ||
        (isSha(source.ref) && source.ref !== entry.resolvedSha) ||
        !isDeepStrictEqual(entry, { ...source, resolvedSha: entry.resolvedSha })
      );
    })
  )
    throw Error(`External skill lock mismatch: ${lock.name}`);
}
