import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { artifactDirectoryAccess, type ArtifactDirectoryAccess } from './artifact-directory.js';
import { rejectPublication } from './artifact-publication.js';
import {
  type LayoutArtifactEntry,
  type LayoutArtifactIdentity,
  type LayoutArtifactStore,
  type LayoutArtifactStoreIdentity,
  type VerificationConflict,
} from './artifacts.js';
import { isInnerRelPath, isInside, sha256, toPosix } from './fs.js';
import type { Artifacts, Ownership } from './writer.js';

export type Store = LayoutArtifactStore & Required<Pick<LayoutArtifactStore, 'reject'>>;

type Row = [rel: string, hash: string, mode: number];

export type PlannedArtifact = {
  identity: LayoutArtifactIdentity;
  entries: LayoutArtifactEntry[];
  rows: Row[];
  parents: Set<string>;
};

export type StorePath = { location: string; trusted: LayoutArtifactStoreIdentity };

export type StoreDirectory = { location: string; id: string };

export type PublishedArtifact = { target: string; absoluteTarget: string; assertCurrent(): void };

export type Inspection =
  | VerificationConflict
  | { status: 'missing'; scope: StoreDirectory }
  | {
      status: 'verified' | 'incomplete';
      scope: StoreDirectory;
      preimages: Map<string, string>;
      missing: string[];
    };

type ConflictCode = VerificationConflict['code'];

export const conflict = (code: ConflictCode): VerificationConflict => ({ status: 'conflict', code });

const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;

const stats = { bigint: true, throwIfNoEntry: false } as const;

export const entryId = (stat: BigIntStats) => `${stat.dev}:${stat.ino}`;

export const preimage = (stat: BigIntStats) =>
  `${entryId(stat)}:${stat.mode}:${stat.size}:${stat.nlink}:${stat.mtimeNs}:${stat.ctimeNs}`;

export const sameEntry = (actual: BigIntStats | string | undefined, before: BigIntStats) =>
  !!actual && typeof actual !== 'string' && preimage(actual) === preimage(before);

export const execBits = 0o111;

function filesIn(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return filesIn(path.join(dir, entry.name), rel);
    return [rel];
  });
}

export function validateOld(root: string, group: string, old: Ownership, store: Store) {
  const dir = path.join(root, group);
  let stat;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    if (!existsSync(dir)) store.reject('broken-link', group);
    const target = realpathSync(dir);
    if (
      path.relative(path.dirname(target), store.trustedArtifacts.path) === '' &&
      /^[a-f0-9]{64}$/.test(path.basename(target))
    ) {
      return validatePublishedBinding(target, group, old, store);
    }
    if (!isInside(store.root, dir)) store.reject('outside-store', group);
  } else if (!stat.isDirectory()) store.reject('not-directory', group);
  const files = filesIn(dir).flatMap((rel) => {
    const file = path.join(dir, rel);
    if (!store.nestedLinks?.has(`${group}/${rel}`) || !lstatSync(file).isSymbolicLink()) return [rel];
    if (!existsSync(file) || !isInside(store.root, file)) store.reject('outside-store', `${group}/${rel}`);
    return filesIn(file, rel);
  });
  const changed = files.filter((rel) => {
    const file = path.join(dir, rel);
    return !lstatSync(file).isFile() || old.files[`${group}/${rel}`] !== sha256(readFileSync(file));
  });
  if (changed.length) store.reject('foreign-files', group, changed);
  return true;
}

export function planArtifact(
  group: string,
  entries: readonly LayoutArtifactEntry[],
  select: Artifacts['group'],
  store: LayoutArtifactStore,
): PlannedArtifact | null {
  const selected = entries
    .filter((entry) => {
      if (typeof entry?.rel !== 'string') throw new TypeError(`Invalid staged artifact: ${group}`);
      return select(entry.rel) === group;
    })
    .sort((a, b) => a.rel.localeCompare(b.rel));
  if (!selected.length) return null;
  const files = new Set<string>();
  const parents = new Set<string>();
  const rows: Row[] = selected.map(({ rel, newHash, mode, buf }) => {
    const relative = rel.slice(group.length + 1);
    const name = path.posix.normalize('/' + toPosix(relative)).slice(1);
    if (
      !isInnerRelPath(rel) ||
      /\0/.test(relative) ||
      !name ||
      name.endsWith('/') ||
      (process.platform === 'win32' && relative.includes(':')) ||
      files.has(name) ||
      (mode != null && (!Number.isSafeInteger(mode) || mode < 0)) ||
      (typeof buf !== 'string' && !Buffer.isBuffer(buf)) ||
      sha256(buf) !== newHash
    )
      throw new TypeError(`Invalid staged artifact: ${group}`);
    files.add(name);
    for (let parent = path.posix.dirname(name); parent !== '.'; parent = path.posix.dirname(parent))
      parents.add(parent);
    return [name, newHash, mode ?? 0];
  });
  if (rows.some(([name]) => parents.has(name))) throw new TypeError(`Invalid staged artifact: ${group}`);
  // The digest keeps the original relative spelling and stable localeCompare order from v0.3.0.
  const digest = sha256(
    JSON.stringify([
      store.renderer,
      selected.map(({ rel, newHash, mode }) => [rel.slice(group.length + 1), newHash, mode ?? 0]),
    ]),
  );
  return {
    identity: Object.freeze({ digest, target: path.join(store.artifacts, digest) }),
    entries: selected,
    rows,
    parents,
  };
}

export function storePath(store: LayoutArtifactStore): StorePath {
  return { location: path.resolve(store.artifacts), trusted: store.trustedArtifacts };
}

export function locateStore({ location, trusted }: StorePath): StoreDirectory | VerificationConflict {
  try {
    const physical = realpathSync(location);
    if (path.relative(physical, trusted.path) !== '') return conflict('outside-store');
    const directory = lstatSync(trusted.path, stats);
    const id = `${trusted.dev}:${trusted.ino}`;
    if (!directory?.isDirectory() || entryId(directory) !== id) return conflict('outside-store');
    return { location: trusted.path, id };
  } catch (error) {
    if (errno(error) === 'ELOOP') return conflict('broken-link');
    if (errno(error) === 'ENOENT' || errno(error) === 'ENOTDIR') return conflict('outside-store');
    return conflict('unreadable');
  }
}

function inside(directory: string, file: string) {
  const relative = path.relative(directory, file);
  return (
    relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)
  );
}

function linkTarget(file: string): string | VerificationConflict {
  try {
    return realpathSync(file);
  } catch (error) {
    if (['ELOOP', 'ENOENT', 'ENOTDIR'].includes(errno(error) ?? '')) return conflict('broken-link');
    throw error;
  }
}

function linkConflict(target: string, parent: string, scope: StoreDirectory): ConflictCode {
  const resolved = linkTarget(path.resolve(parent, target));
  if (typeof resolved !== 'string') return resolved.code;
  return inside(scope.location, resolved) ? 'modified-artifact' : 'outside-store';
}

export function withDirectory<T>(
  access: ArtifactDirectoryAccess,
  parent: number,
  name: string,
  before: BigIntStats,
  run: (fd: number) => T,
): T {
  const fd = access.openDirectory(parent, name);
  try {
    if (preimage(fstatSync(fd, { bigint: true })) !== preimage(before))
      throw new Error('Artifact directory changed while opening');
    return run(fd);
  } finally {
    closeSync(fd);
  }
}

function matchesHash(
  access: ArtifactDirectoryAccess,
  parent: number,
  name: string,
  before: BigIntStats,
  hash: unknown,
) {
  if (!before.isFile() || before.nlink !== 1n) return false;
  const fd = access.openFile(parent, name);
  try {
    return (
      preimage(fstatSync(fd, { bigint: true })) === preimage(before) &&
      sha256(readFileSync(fd)) === hash &&
      preimage(fstatSync(fd, { bigint: true })) === preimage(before) &&
      sameEntry(access.entry(parent, name), before)
    );
  } finally {
    closeSync(fd);
  }
}

function matchesFileByPath(
  file: string,
  before: BigIntStats,
  hash: unknown,
  modeSpec?: [rel: string, mode: number],
) {
  if (!before.isFile() || before.nlink !== 1n) return false;
  if (path.relative(file, realpathSync(file)) !== '') return false;
  if (modeSpec && process.platform !== 'win32') {
    const [rel, mode] = modeSpec;
    // Publication seals execute bits except under .git, which retains its staged mode.
    const expected = rel.split('/').includes('.git') ? mode & execBits : mode & execBits ? execBits : 0;
    if ((Number(before.mode) & execBits) !== expected) return false;
  }
  const flags =
    process.platform === 'win32'
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(file, flags);
  try {
    const after = lstatSync(file, stats);
    return (
      preimage(fstatSync(fd, { bigint: true })) === preimage(before) &&
      sha256(readFileSync(fd)) === hash &&
      preimage(fstatSync(fd, { bigint: true })) === preimage(before) &&
      !!after &&
      preimage(after) === preimage(before)
    );
  } finally {
    closeSync(fd);
  }
}

export function inspectContentsByPath(
  plan: PlannedArtifact,
  physical: string,
  entry: BigIntStats,
  scope: StoreDirectory,
): Inspection {
  if (entry.isSymbolicLink())
    return conflict(linkConflict(entry.isSymbolicLink() ? physical : physical, path.dirname(physical), scope));
  if (!entry.isDirectory()) return conflict('not-directory');
  const pending = new Map(plan.rows.map((row) => [row[0], row]));
  const preimages = new Map<string, string>();
  const visit = (dir: string, parent: string, before: BigIntStats): ConflictCode | undefined => {
    if (path.relative(dir, realpathSync(dir)) !== '') return 'outside-store';
    preimages.set(parent, preimage(before));
    for (const name of readdirSync(dir).sort()) {
      const rel = parent ? `${parent}/${name}` : name;
      const file = path.join(dir, name);
      const current = lstatSync(file, stats);
      if (!current) return 'unverifiable-identity';
      const row = pending.get(rel);
      if (!row && !plan.parents.has(rel)) return 'foreign-artifact-files';
      if (current.isSymbolicLink()) return linkConflict(file, dir, scope);
      if (row) {
        if (!matchesFileByPath(file, current, row[1], [rel, row[2]])) return 'modified-artifact';
        preimages.set(rel, preimage(current));
        pending.delete(rel);
      } else {
        if (!current.isDirectory()) return 'modified-artifact';
        const issue = visit(file, rel, current);
        if (issue) return issue;
      }
    }
    const after = lstatSync(dir, stats);
    if (!after || preimage(after) !== preimage(before)) return 'unverifiable-identity';
  };
  const issue = visit(physical, '', entry);
  if (issue) return conflict(issue);
  const missing = [...pending.keys()];
  return { status: missing.length ? 'incomplete' : 'verified', scope, preimages, missing };
}

export function inspectContents(
  plan: PlannedArtifact,
  access: ArtifactDirectoryAccess,
  storeFd: number,
  snapshotName: string,
  entry: BigIntStats | string,
  scope: StoreDirectory,
): Inspection {
  if (typeof entry === 'string') return conflict(linkConflict(entry, scope.location, scope));
  if (!entry.isDirectory()) return conflict('not-directory');
  const pending = new Map(plan.rows.map((row) => [row[0], row]));
  const preimages = new Map<string, string>();
  const visit = (dir: number, parent: string, before: BigIntStats): ConflictCode | undefined => {
    preimages.set(parent, preimage(before));
    for (const name of access.names(dir)) {
      const rel = parent ? `${parent}/${name}` : name;
      const row = pending.get(rel);
      if (!row && !plan.parents.has(rel)) return 'foreign-artifact-files';
      const current = access.entry(dir, name);
      if (!current) return 'unverifiable-identity';
      if (typeof current === 'string')
        return linkConflict(current, path.join(scope.location, snapshotName, parent), scope);
      if (row) {
        const [rel, hash, mode] = row;
        if (process.platform !== 'win32') {
          // Publication seals execute bits except under .git, which retains its staged mode.
          const expected = rel.split('/').includes('.git') ? mode & execBits : mode & execBits ? execBits : 0;
          if ((Number(current.mode) & execBits) !== expected) return 'modified-artifact';
        }
        if (!matchesHash(access, dir, name, current, hash)) return 'modified-artifact';
        preimages.set(rel, preimage(current));
        pending.delete(rel);
      } else {
        if (!current.isDirectory()) return 'modified-artifact';
        const issue = withDirectory(access, dir, name, current, (child) => visit(child, rel, current));
        if (issue) return issue;
        if (!sameEntry(access.entry(dir, name), current)) return 'unverifiable-identity';
      }
    }
    if (preimage(fstatSync(dir, { bigint: true })) !== preimage(before)) return 'unverifiable-identity';
  };
  const issue = withDirectory(access, storeFd, snapshotName, entry, (snapshot) => visit(snapshot, '', entry));
  if (issue) return conflict(issue);
  if (!sameEntry(access.entry(storeFd, snapshotName), entry)) return conflict('unverifiable-identity');
  const missing = [...pending.keys()];
  return { status: missing.length ? 'incomplete' : 'verified', scope, preimages, missing };
}

export function openStore(scope: StoreDirectory, paths: StorePath) {
  const fd = openSync(scope.location, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (entryId(fstatSync(fd, { bigint: true })) === scope.id && isDeepStrictEqual(locateStore(paths), scope))
      return fd;
    throw new Error('Artifact store changed while opening');
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function inspectSnapshot(
  plan: PlannedArtifact,
  access: ArtifactDirectoryAccess,
  fd: number,
  scope: StoreDirectory,
): Inspection {
  const entry = access.entry(fd, plan.identity.digest);
  return entry
    ? inspectContents(plan, access, fd, plan.identity.digest, entry, scope)
    : { status: 'missing', scope };
}

export function inspect(plan: PlannedArtifact, target: string, store: StorePath): Inspection {
  try {
    const scope = locateStore(store);
    if ('status' in scope) return scope;
    const physical = path.join(scope.location, plan.identity.digest);
    const expected = path.join(store.location, plan.identity.digest);
    if (target !== expected && target !== physical)
      return conflict(
        inside(store.location, target) || inside(scope.location, target) ? 'address-mismatch' : 'outside-store',
      );
    const access = artifactDirectoryAccess();
    if (!access) {
      const entry = lstatSync(physical, stats);
      const result: Inspection = entry
        ? inspectContentsByPath(plan, physical, entry, scope)
        : { status: 'missing', scope };
      return isDeepStrictEqual(locateStore(store), scope) ? result : conflict('outside-store');
    }
    try {
      const fd = openStore(scope, store);
      try {
        const result = inspectSnapshot(plan, access, fd, scope);
        return isDeepStrictEqual(locateStore(store), scope) ? result : conflict('outside-store');
      } finally {
        closeSync(fd);
      }
    } finally {
      access.close();
    }
  } catch (error) {
    if (errno(error) === 'ELOOP') return conflict('broken-link');
    if (errno(error) === 'ENOTDIR') return conflict('not-directory');
    return conflict('unreadable');
  }
}

function validatePublishedBinding(target: string, group: string, old: Ownership, store: Store): true {
  const paths = storePath(store);
  const scope = locateStore(paths);
  if ('status' in scope) return rejectPublication(store, scope, group);
  const access = artifactDirectoryAccess();
  if (!access) {
    try {
      const entry = lstatSync(target, stats);
      if (!entry?.isDirectory() || path.relative(target, realpathSync(target)) !== '')
        return store.reject('modified-artifact', group);
      const changed: string[] = [];
      const visit = (dir: string, prefix: string, before: BigIntStats) => {
        if (path.relative(dir, realpathSync(dir)) !== '') store.reject('outside-store', group);
        for (const child of readdirSync(dir).sort()) {
          const rel = prefix ? `${prefix}/${child}` : child;
          const file = path.join(dir, child);
          const stat = lstatSync(file, stats);
          if (!stat) return store.reject('modified-artifact', group);
          if (stat.isDirectory()) visit(file, rel, stat);
          else if (stat.isSymbolicLink() || !matchesFileByPath(file, stat, old.files[`${group}/${rel}`]))
            changed.push(rel);
        }
        const after = lstatSync(dir, stats);
        if (!after || preimage(after) !== preimage(before)) store.reject('modified-artifact', group);
      };
      visit(target, '', entry);
      if (!isDeepStrictEqual(locateStore(paths), scope)) return store.reject('outside-store', group);
      if (changed.length) store.reject('foreign-files', group, changed);
      return true;
    } catch (error) {
      const code = errno(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return store.reject('modified-artifact', group);
      throw error;
    }
  }
  try {
    const fd = openStore(scope, paths);
    try {
      const name = path.basename(target);
      const entry = access.entry(fd, name);
      if (!entry || typeof entry === 'string' || !entry.isDirectory())
        return store.reject('modified-artifact', group);
      const changed: string[] = [];
      const visit = (dir: number, prefix: string, before: BigIntStats) => {
        for (const child of access.names(dir)) {
          const rel = prefix ? `${prefix}/${child}` : child;
          const entry = access.entry(dir, child);
          if (entry && typeof entry !== 'string' && entry.isDirectory()) {
            withDirectory(access, dir, child, entry, (fd) => visit(fd, rel, entry));
            if (!sameEntry(access.entry(dir, child), entry)) store.reject('modified-artifact', group);
          } else if (
            !entry ||
            typeof entry === 'string' ||
            !matchesHash(access, dir, child, entry, old.files[`${group}/${rel}`])
          ) {
            changed.push(rel);
          }
        }
        if (preimage(fstatSync(dir, { bigint: true })) !== preimage(before))
          store.reject('modified-artifact', group);
      };
      withDirectory(access, fd, name, entry, (dir) => visit(dir, '', entry));
      if (!sameEntry(access.entry(fd, name), entry) || !isDeepStrictEqual(locateStore(paths), scope))
        return store.reject('modified-artifact', group);
      if (changed.length) store.reject('foreign-files', group, changed);
      return true;
    } finally {
      closeSync(fd);
    }
  } finally {
    access.close();
  }
}
