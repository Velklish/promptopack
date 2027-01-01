import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { entry, statOf } from '../delivery/layout-journal.js';
import {
  collectSharedDirs,
  collectSkills,
  SHARED_DIR,
  type Skill,
  type SkillSource,
} from '../layout/skills.js';
import {
  canonicalRepo,
  checkExternalLock,
  isName,
  isSha,
  isTag,
  lockedModule,
  sourceRef,
  type ExternalSkillLockEntry,
  type ExternalSourceLockMap,
  type ModuleSourceLockEntry,
  type ResolvedExternalSkillEntry,
} from './external-skills.js';
import { readModule, type ModuleHostPolicy, type ModuleManifest } from './manifest.js';
import { readText, snapshot } from './store.js';

export interface ModuleBundleRequest {
  readonly name: string;
  readonly repo: string;
  readonly ref: string;
  readonly profile?: string;
  readonly releaseSha?: string;
}
export interface BundleLocalOverrides {
  readonly modules?: Readonly<Record<string, string>>;
  readonly externalSkills?: Readonly<Record<string, string>>;
}
export interface ResolveModuleBundleOptions {
  readonly storeDir?: string;
  readonly policy?: ModuleHostPolicy;
  readonly externalLock?: ExternalSourceLockMap;
  readonly requireLockedExternalSkills?: boolean;
  readonly offlineLocked?: boolean;
  readonly localOverrides?: BundleLocalOverrides;
  readonly allowFloatingRefs?: boolean;
}
export interface ResolvedModule {
  readonly name: string;
  readonly repo: string;
  readonly ref: string;
  readonly dir: string;
  readonly sha?: string;
  readonly profile: ModuleSourceLockEntry['profile'];
  readonly manifest: ModuleManifest;
  readonly externalSkills: readonly ResolvedExternalSkillEntry[];
}
export interface ResolvedModuleBundle {
  readonly modules: readonly ResolvedModule[];
  readonly externalLock: ExternalSourceLockMap;
  readonly skills: readonly Skill[];
  readonly sharedDirs: readonly { srcAbs: string; source: string }[];
  readonly rules: readonly string[];
}

function override(map: Readonly<Record<string, string>> | undefined, key: string) {
  if (!map || !Object.hasOwn(map, key)) return;
  const dir = map[key];
  if (!path.isAbsolute(dir) || !lstatSync(dir).isDirectory()) throw Error(`Invalid local override: ${key}`);
  return realpathSync(dir);
}

function skillSource(owner: string, dirAbs: string, external?: ResolvedExternalSkillEntry): SkillSource {
  const include = external?.skills?.filter((name) => !external.exclude?.includes(name));
  const source = {
    source: owner,
    ownerLabel: owner,
    coords: external?.repo ?? owner,
    dirAbs,
    relBase: external ? external.path || '.' : 'skills',
    include,
    exclude: external?.exclude?.slice(),
  };
  const stat = statOf(dirAbs);
  if (!external && !stat) return source;
  if (!stat?.isDirectory() || realpathSync(dirAbs) !== dirAbs)
    throw Error(`Missing or unsafe skills directory: ${dirAbs}`);
  for (const name of readdirSync(dirAbs)) {
    if (
      name === '.git' ||
      (name !== SHARED_DIR && ((include && !include.includes(name)) || source.exclude?.includes(name)))
    )
      continue;
    const dir = path.join(dirAbs, name);
    const child = lstatSync(dir);
    if (child.isSymbolicLink()) throw Error(`Unsafe skill: ${name}`);
    if (!child.isDirectory()) continue;
    if (name !== SHARED_DIR) {
      if (!statOf(path.join(dir, 'SKILL.md'))) {
        if (external && !include) continue;
        throw Error(`Missing SKILL.md: ${name}`);
      }
    }
    checkTextTree(dir);
  }
  return source;
}

export function checkTextTree(dir: string) {
  if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) throw Error(`Unsafe directory: ${dir}`);
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (name.isDirectory()) checkTextTree(path.join(dir, name.name));
    else readText(dir, name.name);
  }
}

export async function resolveModuleBundle(
  requests: readonly ModuleBundleRequest[] | ModuleBundleRequest,
  options: ResolveModuleBundleOptions = {},
): Promise<ResolvedModuleBundle> {
  const { externalLock, policy, localOverrides, offlineLocked, requireLockedExternalSkills } = options;
  if (localOverrides && process.env.CI === 'true') throw Error('Local overrides forbidden in CI');
  if ((offlineLocked || requireLockedExternalSkills) && !externalLock) throw Error('Missing external lock');
  if (localOverrides && externalLock) throw Error('Local overrides cannot be locked');
  const modules: ResolvedModule[] = [];
  const sources: SkillSource[] = [];
  const rules: string[] = [];
  const locks: Record<string, ModuleSourceLockEntry> = {};
  const fetched = new Map<string, ReturnType<typeof snapshot>>();
  const list: readonly ModuleBundleRequest[] = Array.isArray(requests) ? requests : [requests];
  for (const request of list) {
    const { name, profile = 'full', releaseSha } = request;
    if (!isName(name) || modules.some((m) => m.name === name))
      throw Error(`Invalid or duplicate module: ${name}`);
    if (profile !== 'full' && profile !== 'base') throw Error('Invalid snapshot profile');
    const repo = canonicalRepo(request.repo, policy);
    const ref = sourceRef(request.ref);
    const source = { name, repo, ref, profile } as const;
    const lock = lockedModule(source, externalLock);
    if (releaseSha !== undefined && (!isSha(releaseSha) || (lock && releaseSha !== lock.moduleSha)))
      throw Error(`Invalid releaseSha: ${name}`);
    const local = override(localOverrides?.modules, name);
    if (!local && !isTag(ref) && !isSha(ref) && !options.allowFloatingRefs)
      throw Error(`Expected a pinned module ref: ${ref}`);
    const { dir, sha } = local
      ? { dir: local, sha: undefined }
      : snapshot(repo, ref, profile, options, lock?.moduleSha ?? releaseSha, true);
    const manifest = readModule(dir, policy, false, profile === 'base' ? name : undefined);
    if (manifest.name !== name) throw Error(`Module name mismatch: ${name}`);
    const declarations = manifest.externalSkills ?? [];
    if (lock) checkExternalLock(declarations, lock);
    const externalSkills: ResolvedExternalSkillEntry[] = [];
    const pins: ExternalSkillLockEntry[] = [];
    sources.push(skillSource(name, path.join(dir, 'skills')));
    for (const [index, declared] of declarations.entries()) {
      const localDir = override(localOverrides?.externalSkills, declared.repo);
      const pin = lock?.externalSkills[index].resolvedSha;
      const key = JSON.stringify([declared.repo, declared.ref, pin]);
      if (!localDir && !fetched.has(key))
        fetched.set(key, snapshot(declared.repo, declared.ref, 'full', options, pin));
      const resolved = fetched.get(key);
      const root = localDir ?? resolved!.dir;
      const external: ResolvedExternalSkillEntry = {
        ...declared,
        status: 'resolved',
        dir: declared.path ? entry(root, declared.path) : root,
        resolvedSha: resolved?.sha,
      };
      sources.push(skillSource(name, external.dir, external));
      externalSkills.push(external);
      if (resolved) pins.push({ ...declared, resolvedSha: resolved.sha });
    }
    const defaults = statOf(entry(dir, 'rules/AGENTS.md')) ? ['AGENTS.md'] : [];
    for (const rule of manifest.rules ?? defaults) {
      readText(dir, `rules/${rule}`);
      rules.push(path.join(dir, 'rules', rule));
    }
    if (sha && pins.length === declarations.length)
      locks[`${name}@${ref}`] = { ...source, moduleSha: sha, externalSkills: pins };
    modules.push({ ...source, dir, sha, manifest, externalSkills });
  }
  const { skills, errors, conflicts, missingDeclared } = collectSkills(sources);
  if (errors.length) throw Error(errors.join('\n'));
  if (missingDeclared.length)
    throw Error(`Missing skills: ${missingDeclared.flatMap((m) => m.names).join(', ')}`);
  if (conflicts.length) throw Error(`Conflicting skills: ${conflicts.map((c) => c.name).join(', ')}`);
  return { modules, skills, rules, sharedDirs: collectSharedDirs(sources), externalLock: locks };
}
