import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, renameSync } from 'node:fs';
import path from 'node:path';
import { type DirectoryIdentity } from './staging.js';
export { qualifyStagingHelper, stageImage, stageImages } from './staging.js';
export type {
  DirectoryIdentity,
  PublicationWorkspace,
  StagingPaths,
  StagingProof,
  StagingRequest,
  StagingRuntime,
} from './staging.js';

const swap = 2,
  exclusive = 4,
  noFollowAny = 16;

const linuxNoReplace = 1,
  linuxExchange = 2;

const requiredCapabilities = 0x00040000 | 0x00080000;

export const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

export const darwinCloseOnExec = 0x01000000;

export const darwinRemoveDirectory = 0x0080;

export const stagingAlphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

export const unsupported = () => new Error('Protected hook publication unavailable');

export const directoryChanged = () => new Error('Protected directory changed');

export const stagingFailed = () => new Error('Protected staging failed');

type PlatformMode = 'darwin-arm64' | 'linux' | 'portable';

export function platformMode(): PlatformMode {
  if (process.permission) throw unsupported();
  if (process.platform === 'darwin' && process.arch === 'arm64') return 'darwin-arm64';
  if (process.platform === 'linux') return 'linux';
  if (process.platform === 'win32' || process.platform === 'darwin') return 'portable';
  throw unsupported();
}

export function darwinStaging(ffi: typeof import('node:ffi')) {
  try {
    // Darwin's public openat is variadic. __openat has a fixed signature.
    const { lib, functions } = ffi.dlopen(null, {
      __openat: { arguments: ['i32', 'pointer', 'i32', 'u16'], return: 'i32' },
      mkdirat: { arguments: ['i32', 'pointer', 'u16'], return: 'i32' },
      __error: { arguments: [], return: 'pointer' },
      unlinkat: { arguments: ['i32', 'pointer', 'i32'], return: 'i32' },
    });
    return { lib, functions, errno: () => ffi.getInt32(functions.__error(), 0) };
  } catch {
    /* The staging helper only needs fchdir. */
  }
}

function nativeLibrary() {
  const mode = platformMode();
  if (mode === 'portable') throw unsupported();
  try {
    const ffi = process.getBuiltinModule('node:ffi') as typeof import('node:ffi') | undefined;
    if (ffi) {
      if (mode === 'darwin-arm64') {
        const native = ffi.dlopen(null, {
          getattrlist: { arguments: ['pointer', 'pointer', 'pointer', 'u64', 'u32'], return: 'i32' },
          renameatx_np: { arguments: ['i32', 'pointer', 'i32', 'pointer', 'u32'], return: 'i32' },
        });
        return { mode, ...native, staging: darwinStaging(ffi) };
      }
      return {
        mode,
        ...ffi.dlopen(null, {
          fchdir: { arguments: ['i32'], return: 'i32' },
          renameat2: { arguments: ['i32', 'pointer', 'i32', 'pointer', 'u32'], return: 'i32' },
        }),
      };
    }
  } catch {
    /* Runtime or native symbols unavailable. */
  }
  throw unsupported();
}

let library: ReturnType<typeof nativeLibrary> | undefined;

export function getLibrary() {
  const mode = platformMode();
  if (!library || library.mode !== mode) library = nativeLibrary();
  return library;
}

export function pathname(file: string) {
  if (file.includes('\0') || Buffer.from(file).toString() !== file) throw unsupported();
  return Buffer.from(file + '\0');
}

export function directoryId(stat: { dev: bigint; ino: bigint; birthtimeNs: bigint }) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function assertRelativeSegmentsSafe(anchor: string, target: string) {
  const rel = path.relative(anchor, target);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw unsupported();
  const segments = rel.split(path.sep);
  let cur = anchor;
  for (let i = 0; i < segments.length - 1; i++) {
    cur = path.join(cur, segments[i]);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new Error('Protected directory changed');
  }
  return rel;
}

export function assertProtectedVolume(files: readonly string[]) {
  const mode = platformMode();
  const directories = new Set<string>();
  for (const file of files) {
    let dir = path.dirname(file);
    while (!lstatSync(dir, { throwIfNoEntry: false })) dir = path.dirname(dir);
    if (lstatSync(dir).isSymbolicLink()) throw unsupported();
    directories.add(dir);
  }
  if (mode === 'portable') return;
  const native = getLibrary();
  if (native.mode !== 'darwin-arm64') return;
  for (const dir of directories) {
    const attributes = Buffer.alloc(24);
    attributes.writeUInt16LE(5); // ATTR_BIT_MAP_COUNT
    attributes.writeUInt32LE(0x80020000, 8); // ATTR_VOL_INFO | ATTR_VOL_CAPABILITIES
    const reply = Buffer.alloc(36);
    if (
      native.functions.getattrlist(pathname(dir), attributes, reply, 36n, 0) !== 0 ||
      reply.readUInt32LE() !== reply.length ||
      (reply.readUInt32LE(8) & reply.readUInt32LE(24) & requiredCapabilities) !== requiredCapabilities
    )
      throw unsupported();
  }
}

export function protectedRename(from: string, to: string, exchange: boolean, anchor: DirectoryIdentity) {
  const mode = platformMode();
  const relFrom = assertRelativeSegmentsSafe(anchor.directory, from);
  const relTo = assertRelativeSegmentsSafe(anchor.directory, to);
  if (mode === 'portable') {
    const anchorStat = lstatSync(anchor.directory, { bigint: true, throwIfNoEntry: false });
    if (
      !anchorStat ||
      anchorStat.isSymbolicLink() ||
      !anchorStat.isDirectory() ||
      directoryId(anchorStat) !== anchor.id
    )
      throw new Error('Protected directory changed');
    if (!exchange) {
      if (lstatSync(to, { throwIfNoEntry: false })) throw new Error('Protected hook publication conflict');
      renameSync(from, to);
      return;
    }
    const fromStat = lstatSync(from, { throwIfNoEntry: false });
    const toStat = lstatSync(to, { throwIfNoEntry: false });
    if (
      !fromStat ||
      fromStat.isSymbolicLink() ||
      !fromStat.isFile() ||
      !toStat ||
      toStat.isSymbolicLink() ||
      !toStat.isFile()
    ) {
      throw new Error('Protected hook publication conflict');
    }
    const backup = path.join(path.dirname(from), `.swap-${randomUUID()}`);
    renameSync(to, backup);
    try {
      renameSync(from, to);
    } catch (error) {
      try {
        renameSync(backup, to);
      } catch {
        /* Best-effort restore of displaced target. */
      }
      throw error;
    }
    renameSync(backup, from);
    return;
  }
  const native = getLibrary();
  const src = pathname(relFrom),
    dst = pathname(relTo);
  const fd = openSync(anchor.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (anchor.id !== directoryId(stat)) throw new Error('Protected directory changed');
    const result =
      native.mode === 'darwin-arm64'
        ? native.functions.renameatx_np(fd, src, fd, dst, noFollowAny | (exchange ? swap : exclusive))
        : native.functions.renameat2(fd, src, fd, dst, exchange ? linuxExchange : linuxNoReplace);
    if (result !== 0) throw new Error('Protected hook publication conflict');
  } finally {
    closeSync(fd);
  }
}
