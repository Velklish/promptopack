import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { artifactDirectoryAccess, type ArtifactDirectoryAccess } from './artifact-directory.js';
import {
  entryId,
  execBits,
  inspect,
  inspectContents,
  inspectContentsByPath,
  inspectSnapshot,
  locateStore,
  openStore,
  preimage,
  sameEntry,
  withDirectory,
  type Inspection,
  type PlannedArtifact,
  type PublishedArtifact,
  type Store,
  type StoreDirectory,
  type StorePath,
} from './artifact-inspection.js';
import { type LayoutArtifactEntry, type VerificationConflict } from './artifacts.js';

export function rejectPublication(store: Store, result: VerificationConflict, target: string): never {
  switch (result.code) {
    case 'broken-link':
    case 'outside-store':
    case 'not-directory':
    case 'foreign-artifact-files':
      return store.reject(result.code, target);
    default:
      return store.reject('modified-artifact', target);
  }
}

export function checkPublication(plan: PlannedArtifact, store: Store, paths: StorePath) {
  const result = inspect(plan, path.join(paths.location, plan.identity.digest), paths);
  const target = plan.identity.target;
  if (result.status === 'conflict') return rejectPublication(store, result, target);
  if (result.status === 'incomplete') return store.reject('modified-artifact', target);
  return result;
}

function writeStaged(
  access: ArtifactDirectoryAccess,
  dir: number,
  [name, ...tail]: string[],
  entry: LayoutArtifactEntry,
) {
  if (!tail.length) {
    const file = access.createFile(dir, name);
    try {
      writeFileSync(file, entry.buf);
      if (entry.mode) fchmodSync(file, fstatSync(file).mode | (entry.mode & 0o7777));
    } finally {
      closeSync(file);
    }
    return;
  }
  access.mkdir(dir, name, 0o777, true);
  const child = access.openDirectory(dir, name);
  try {
    writeStaged(access, child, tail, entry);
  } finally {
    closeSync(child);
  }
}

function sealStaged(access: ArtifactDirectoryAccess, fd: number, sealSelf = true) {
  for (const name of access.names(fd)) {
    if (name === '.git') continue;
    const entry = access.entry(fd, name);
    if (entry && typeof entry !== 'string' && entry.isDirectory()) {
      withDirectory(access, fd, name, entry, (child) => sealStaged(access, child, true));
    } else if (entry && typeof entry !== 'string' && entry.isFile() && entry.nlink === 1n) {
      const file = access.openFile(fd, name);
      try {
        if (preimage(fstatSync(file, { bigint: true })) !== preimage(entry))
          throw new Error('Staged artifact file changed');
        fchmodSync(file, Number(entry.mode) & execBits ? 0o555 : 0o444);
      } finally {
        closeSync(file);
      }
    } else {
      throw new Error('Invalid staged artifact entry');
    }
  }
  if (sealSelf) fchmodSync(fd, 0o555);
}

function cleanStaging(access: ArtifactDirectoryAccess, fd: number) {
  fchmodSync(fd, 0o700);
  for (const name of access.names(fd)) {
    const entry = access.entry(fd, name);
    if (!entry) continue;
    if (typeof entry !== 'string' && entry.isDirectory()) {
      withDirectory(access, fd, name, entry, (child) => cleanStaging(access, child));
      const remaining = access.entry(fd, name);
      if (remaining && typeof remaining !== 'string' && entryId(remaining) === entryId(entry))
        access.remove(fd, name, true);
    } else {
      access.remove(fd, name, false);
    }
  }
}

function publishDirect(
  plan: PlannedArtifact,
  store: Store,
  paths: StorePath,
  scope: StoreDirectory,
  unavailable: string,
  published: (before: Inspection) => PublishedArtifact,
): PublishedArtifact {
  if (process.permission) throw new Error(unavailable);
  const isLinux = process.platform === 'linux';
  const isPortable =
    process.platform === 'win32' || (process.platform === 'darwin' && process.arch !== 'arm64');
  if (!isLinux && !isPortable) throw new Error(unavailable);
  const ffi = isLinux
    ? (process.getBuiltinModule('node:ffi') as typeof import('node:ffi') | undefined)
    : undefined;
  if (isLinux && !ffi) throw new Error(unavailable);
  const native = ffi?.dlopen(null, {
    renameat2: { arguments: ['i32', 'pointer', 'i32', 'pointer', 'u32'], return: 'i32' },
  });
  const target = plan.identity.target;
  try {
    const check = () => {
      const result = checkPublication(plan, store, paths);
      if (result.status === 'incomplete') return store.reject('modified-artifact', target);
      return result;
    };
    const current = check();
    if (current.status === 'verified') return published(current);

    const storeFd = process.platform === 'win32' ? null : openStore(scope, paths);
    try {
      const stagingName = `.artifact-${randomUUID()}`;
      const stagingDir = path.join(scope.location, stagingName);
      mkdirSync(stagingDir, { mode: 0o700 });
      if (process.platform !== 'win32') chmodSync(stagingDir, 0o700);
      const privateDir = lstatSync(stagingDir, { bigint: true });
      if (
        privateDir.isSymbolicLink() ||
        !privateDir.isDirectory() ||
        (process.platform !== 'win32' &&
          (Number(privateDir.uid) !== process.geteuid?.() || (privateDir.mode & 0o777n) !== 0o700n))
      ) {
        rmSync(stagingDir, { recursive: true, force: true });
        throw new Error(`${target}: artifact staging is not private`);
      }
      const stagingFd =
        process.platform === 'win32'
          ? null
          : openSync(stagingDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        if (stagingFd !== null && entryId(fstatSync(stagingFd, { bigint: true })) !== entryId(privateDir))
          throw new Error(`${target}: artifact staging is not private`);
        const snapshotDir = path.join(stagingDir, 'snapshot');
        mkdirSync(snapshotDir, { mode: 0o700 });
        for (const [index, [rel]] of plan.rows.entries()) {
          const segments = rel.split('/');
          let curDir = snapshotDir;
          for (const segment of segments.slice(0, -1)) {
            curDir = path.join(curDir, segment);
            mkdirSync(curDir, { recursive: true });
            const st = lstatSync(curDir, { throwIfNoEntry: false });
            if (!st || st.isSymbolicLink() || !st.isDirectory())
              throw new Error('Invalid staged artifact entry');
          }
          const entry = plan.entries[index];
          const destFile = path.join(curDir, segments.at(-1)!);
          const flags =
            constants.O_WRONLY |
            constants.O_CREAT |
            constants.O_EXCL |
            (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);
          const fileFd = openSync(destFile, flags, 0o600);
          try {
            writeFileSync(fileFd, entry.buf);
            if (entry.mode && process.platform !== 'win32')
              fchmodSync(fileFd, fstatSync(fileFd).mode | (entry.mode & 0o7777));
          } finally {
            closeSync(fileFd);
          }
        }
        if (process.platform !== 'win32') {
          const sealTree = (dir: string, sealSelf: boolean) => {
            for (const entryName of readdirSync(dir)) {
              if (entryName === '.git') continue;
              const full = path.join(dir, entryName);
              const st = lstatSync(full, { bigint: true });
              if (st.isDirectory()) sealTree(full, true);
              else if (st.isFile() && st.nlink === 1n)
                chmodSync(full, Number(st.mode) & execBits ? 0o555 : 0o444);
              else throw new Error('Invalid staged artifact entry');
            }
            if (sealSelf) chmodSync(dir, 0o555);
          };
          sealTree(snapshotDir, false);
        }
        const stagedStat = lstatSync(snapshotDir, { bigint: true });
        if (inspectContentsByPath(plan, snapshotDir, stagedStat, scope).status !== 'verified')
          return store.reject('modified-artifact', target);
        const latest = check();
        if (latest.status === 'verified') return published(latest);
        if (!sameEntry(lstatSync(snapshotDir, { bigint: true, throwIfNoEntry: false }), stagedStat))
          return store.reject('modified-artifact', target);

        const destPath = path.join(scope.location, plan.identity.digest);
        let renamed = false;
        if (native && stagingFd !== null && storeFd !== null) {
          renamed =
            native.functions.renameat2(
              stagingFd,
              Buffer.from('snapshot\0'),
              storeFd,
              Buffer.from(plan.identity.digest + '\0'),
              1,
            ) === 0;
        } else if (!lstatSync(destPath, { throwIfNoEntry: false })) {
          try {
            renameSync(snapshotDir, destPath);
            renamed = true;
          } catch {
            renamed = false;
          }
        }
        if (renamed && process.platform !== 'win32') chmodSync(destPath, 0o555);
        const actual = check();
        if (!renamed && actual.status === 'missing')
          throw new Error(`${target}: exclusive artifact rename failed`);
        if (actual.status !== 'verified') return store.reject('modified-artifact', target);
        return published(actual);
      } finally {
        if (stagingFd !== null) closeSync(stagingFd);
        if (process.platform !== 'win32') {
          const unseal = (dir: string) => {
            chmodSync(dir, 0o700);
            for (const entryName of readdirSync(dir)) {
              const full = path.join(dir, entryName);
              const st = lstatSync(full, { throwIfNoEntry: false });
              if (st?.isDirectory()) unseal(full);
            }
          };
          if (existsSync(stagingDir)) unseal(stagingDir);
        }
        const remaining = lstatSync(stagingDir, { bigint: true, throwIfNoEntry: false });
        if (remaining && entryId(remaining) === entryId(privateDir))
          rmSync(stagingDir, { recursive: true, force: true });
      }
    } finally {
      if (storeFd !== null) closeSync(storeFd);
    }
  } finally {
    native?.lib.close();
  }
}

export function publish(plan: PlannedArtifact, store: Store, paths: StorePath): PublishedArtifact {
  const target = plan.identity.target;
  const published = (before: Inspection): PublishedArtifact => ({
    target,
    absoluteTarget: path.join(paths.location, plan.identity.digest),
    assertCurrent() {
      if (!isDeepStrictEqual(checkPublication(plan, store, paths), before))
        store.reject('modified-artifact', target);
    },
  });
  const initial = checkPublication(plan, store, paths);
  if (initial.status === 'verified') return published(initial);
  let access;
  const unavailable = `${target}: atomic artifact publication is unavailable on this runtime`;
  try {
    access = artifactDirectoryAccess();
  } catch (cause) {
    throw new Error(unavailable, { cause });
  }
  if (!access) return publishDirect(plan, store, paths, initial.scope, unavailable, published);
  const scope = initial.scope;
  try {
    const fd = openStore(scope, paths);
    try {
      function check() {
        if (!isDeepStrictEqual(locateStore(paths), scope)) return store.reject('outside-store', target);
        const result = inspectSnapshot(plan, access!, fd, scope);
        if (!isDeepStrictEqual(locateStore(paths), scope)) return store.reject('outside-store', target);
        if (result.status === 'conflict') return rejectPublication(store, result, target);
        if (result.status === 'incomplete') return store.reject('modified-artifact', target);
        return result;
      }
      const current = check();
      if (current.status === 'verified') return published(current);

      const name = `.artifact-${randomUUID()}`;
      access.mkdir(fd, name, 0o700);
      const staging = access.openDirectory(fd, name);
      const privateDir = fstatSync(staging, { bigint: true });
      // Only the publisher's OS identity can replace a name inside this directory.
      if (Number(privateDir.uid) !== process.geteuid?.() || (privateDir.mode & 0o777n) !== 0o700n) {
        closeSync(staging);
        const remaining = access.entry(fd, name);
        if (remaining && typeof remaining !== 'string' && entryId(remaining) === entryId(privateDir))
          access.remove(fd, name, true);
        throw new Error(`${target}: artifact staging is not private`);
      }
      try {
        access.mkdir(staging, 'snapshot', 0o700);
        const snapshot = access.openDirectory(staging, 'snapshot');
        try {
          for (const [index, [rel]] of plan.rows.entries())
            writeStaged(access, snapshot, rel.split('/'), plan.entries[index]);
          sealStaged(access, snapshot, false);
          const staged = fstatSync(snapshot, { bigint: true });
          if (inspectContents(plan, access, staging, 'snapshot', staged, scope).status !== 'verified')
            return store.reject('modified-artifact', target);
          const latest = check();
          if (latest.status === 'verified') return published(latest);
          if (!sameEntry(access.entry(staging, 'snapshot'), staged))
            return store.reject('modified-artifact', target);
          const renamed = access.publish(staging, 'snapshot', fd, plan.identity.digest);
          if (renamed) fchmodSync(snapshot, 0o555);
          const actual = check();
          if (!renamed && actual.status === 'missing')
            throw new Error(`${target}: exclusive artifact rename failed`);
          if (actual.status !== 'verified') return store.reject('modified-artifact', target);
          return published(actual);
        } finally {
          closeSync(snapshot);
        }
      } finally {
        try {
          cleanStaging(access, staging);
          const remaining = access.entry(fd, name);
          if (remaining && typeof remaining !== 'string' && entryId(remaining) === entryId(privateDir))
            access.remove(fd, name, true);
        } finally {
          closeSync(staging);
        }
      }
    } finally {
      closeSync(fd);
    }
  } finally {
    access.close();
  }
}
