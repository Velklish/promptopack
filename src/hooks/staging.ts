import { spawnSync } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { constants as osConstants } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  darwinCloseOnExec,
  darwinRemoveDirectory,
  darwinStaging,
  directoryChanged,
  directoryFlags,
  directoryId,
  getLibrary,
  pathname,
  platformMode,
  stagingAlphabet,
  stagingFailed,
  unsupported,
} from './protected-rename.js';

const helperScript = fileURLToPath(new URL('./stage-image.js', import.meta.url));

export type StagingRuntime =
  | { mode: 'portable' }
  | { mode: 'darwin-arm64'; access: NonNullable<ReturnType<typeof darwinStaging>> }
  | { mode: 'helper'; binary: string; cwd: string; env: NodeJS.ProcessEnv };

const probeResults = new Map<string, boolean>();

export function qualifyStagingHelper(): StagingRuntime {
  const mode = platformMode();
  if (mode === 'portable') return { mode };
  const native = getLibrary();
  if (native.mode === 'darwin-arm64' && native.staging) return { mode: native.mode, access: native.staging };
  const runtime = {
    mode: 'helper' as const,
    binary: process.execPath,
    cwd: process.cwd(),
    env: { ...process.env },
  };
  const environment = Object.keys(runtime.env)
    .sort()
    .map((key) => [key, runtime.env[key]]);
  const key = createHash('sha256')
    .update(JSON.stringify([runtime.binary, helperScript, runtime.cwd, environment]))
    .digest('hex');
  let ready = probeResults.get(key);
  if (ready === undefined) {
    const check = spawnSync(runtime.binary, [helperScript, '--probe'], {
      cwd: runtime.cwd,
      env: runtime.env,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    });
    ready = check.status === 0 && check.stdout === 'ready';
    if (probeResults.size === 16) probeResults.delete(probeResults.keys().next().value!);
    probeResults.set(key, ready);
  }
  if (!ready) throw unsupported();
  return runtime;
}

export interface DirectoryIdentity {
  directory: string;
  id: string;
}

export interface PublicationWorkspace extends DirectoryIdentity {
  helper: StagingRuntime;
}

export interface StagingRequest {
  parent: string;
  ancestor: DirectoryIdentity;
  value: string | null;
  mode: number;
}

export interface StagingPaths {
  parts: string[];
  ancestorIndex: number;
  ancestorId: string;
}

export interface StagingProof {
  parentId: string;
  directory: string;
  directoryId: string;
  imageId: string | null;
  imageSize: number | null;
  imageMode: number | null;
}

function resolveStaging(request: StagingRequest, workspace?: PublicationWorkspace) {
  const { parent, ancestor, value, mode } = request;
  const contains = (base: string, dir: string) => {
    const relative = path.relative(base, dir);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  const anchor = workspace && contains(workspace.directory, ancestor.directory) ? workspace : ancestor;
  const components = (directory: string) =>
    path.relative(anchor.directory, directory).split(path.sep).filter(Boolean);
  const { directory } = ancestor;
  if (!contains(directory, parent)) throw directoryChanged();
  const parts = components(parent);
  return { anchor, parts, ancestorIndex: components(directory).length, ancestorId: ancestor.id, value, mode };
}

function stageImageDarwin(
  access: NonNullable<ReturnType<typeof darwinStaging>>,
  { anchor, parts, ancestorIndex, ancestorId, value, mode }: ReturnType<typeof resolveStaging>,
): StagingProof {
  const { __openat, mkdirat, unlinkat } = access.functions;
  const { ENOENT, EEXIST } = osConstants.errno;
  const flags = directoryFlags | darwinCloseOnExec;
  // Validate each component before opening or creating any directories.
  const names = parts.map(pathname);
  let parent = openSync(anchor.directory, flags);
  try {
    let parentId = directoryId(fstatSync(parent, { bigint: true }));
    if (parentId !== anchor.id) throw directoryChanged();
    for (let index = 0; index <= names.length; index++) {
      if (index === ancestorIndex && parentId !== ancestorId) throw directoryChanged();
      if (index === names.length) break;
      const name = names[index];
      let next = __openat(parent, name, flags, 0);
      if (next < 0) {
        const errno = access.errno();
        if (errno !== ENOENT || index < ancestorIndex) throw stagingFailed();
        if (mkdirat(parent, name, 0o777) < 0 && access.errno() !== EEXIST) throw stagingFailed();
        next = __openat(parent, name, flags, 0);
        if (next < 0) {
          access.errno();
          throw stagingFailed();
        }
      }
      const previous = parent;
      parent = next;
      closeSync(previous);
      parentId = directoryId(fstatSync(parent, { bigint: true }));
    }

    for (let attempt = 0; attempt < 8; attempt++) {
      let suffix = randomInt(stagingAlphabet.length ** 6);
      let directory = '.layout-';
      for (let index = 0; index < 6; index++) {
        directory += stagingAlphabet[suffix % stagingAlphabet.length];
        suffix = Math.floor(suffix / stagingAlphabet.length);
      }
      const name = pathname(directory);
      if (mkdirat(parent, name, 0o700) < 0) {
        if (access.errno() === EEXIST) continue;
        throw stagingFailed();
      }
      const image = pathname('image');
      let stage = -1;
      let created = false;
      let complete = false;
      try {
        stage = __openat(parent, name, flags, 0);
        if (stage < 0) {
          access.errno();
          throw stagingFailed();
        }
        const stat = fstatSync(stage, { bigint: true });
        if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o077n) !== 0n)
          throw new Error('Private staging directory required');
        const proof: StagingProof = {
          parentId,
          directory,
          directoryId: directoryId(stat),
          imageId: null,
          imageSize: null,
          imageMode: null,
        };
        if (value !== null) {
          const file = __openat(
            stage,
            image,
            constants.O_WRONLY |
              constants.O_CREAT |
              constants.O_EXCL |
              constants.O_NOFOLLOW |
              darwinCloseOnExec,
            0o600,
          );
          if (file < 0) {
            access.errno();
            throw stagingFailed();
          }
          created = true;
          try {
            const bytes = Buffer.from(value);
            for (let offset = 0; offset < bytes.length; ) {
              const count = writeSync(file, bytes, offset, bytes.length - offset);
              if (!count) throw stagingFailed();
              offset += count;
            }
            fchmodSync(file, mode);
            const written = fstatSync(file, { bigint: true });
            proof.imageId = directoryId(written);
            proof.imageSize = Number(written.size);
            proof.imageMode = Number(written.mode & 0o777n);
          } finally {
            closeSync(file);
          }
        }
        complete = true;
        return proof;
      } finally {
        if (!complete) {
          if (created && unlinkat(stage, image, 0) < 0) access.errno();
          if (unlinkat(parent, name, darwinRemoveDirectory) < 0) access.errno();
        }
        if (stage >= 0) closeSync(stage);
      }
    }
    throw stagingFailed();
  } finally {
    closeSync(parent);
  }
}

function stageImagePortable(
  anchor: DirectoryIdentity,
  parts: string[],
  ancestorIndex: number,
  ancestorId: string,
  value: string | null,
  mode: number,
): StagingProof {
  const anchorStat = lstatSync(anchor.directory, { bigint: true, throwIfNoEntry: false });
  if (
    !anchorStat ||
    anchorStat.isSymbolicLink() ||
    !anchorStat.isDirectory() ||
    directoryId(anchorStat) !== anchor.id
  )
    throw new Error('Protected directory changed');
  let cur = anchor.directory;
  let parentId = directoryId(anchorStat);
  for (let index = 0; index <= parts.length; index++) {
    if (index === ancestorIndex && parentId !== ancestorId) throw new Error('Protected directory changed');
    if (index === parts.length) break;
    const name = parts[index];
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\'))
      throw new Error('Invalid stage path');
    cur = path.join(cur, name);
    if (index >= ancestorIndex) {
      try {
        mkdirSync(cur);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const stat = lstatSync(cur, { bigint: true, throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Protected directory changed');
    parentId = directoryId(stat);
  }
  const stageDir = mkdtempSync(path.join(cur, '.layout-'));
  if (process.platform !== 'win32') chmodSync(stageDir, 0o700);
  const stageStat = lstatSync(stageDir, { bigint: true });
  if (
    stageStat.isSymbolicLink() ||
    !stageStat.isDirectory() ||
    (process.platform !== 'win32' &&
      (Number(stageStat.uid) !== process.getuid?.() || Number(stageStat.mode) & 0o077))
  ) {
    throw new Error('Private staging directory required');
  }
  const proof: StagingProof = {
    parentId,
    directory: path.basename(stageDir),
    directoryId: directoryId(stageStat),
    imageId: null,
    imageSize: null,
    imageMode: null,
  };
  if (value !== null) {
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);
    const fd = openSync(path.join(stageDir, 'image'), flags, 0o600);
    try {
      writeFileSync(fd, value);
      if (process.platform !== 'win32') fchmodSync(fd, mode);
      const written = fstatSync(fd, { bigint: true });
      proof.imageId = directoryId(written);
      proof.imageSize = Number(written.size);
      proof.imageMode = Number(written.mode & 0o777n);
    } finally {
      closeSync(fd);
    }
  }
  return proof;
}

export function stageImages(
  requests: readonly StagingRequest[],
  workspace?: PublicationWorkspace,
): StagingProof[] {
  platformMode();
  if (!requests.length) return [];
  const runtime = workspace?.helper ?? qualifyStagingHelper();
  const jobs = requests.map((request) => resolveStaging(request, workspace));
  if (runtime.mode === 'portable')
    return jobs.map(({ anchor, parts, ancestorIndex, ancestorId, value, mode }) =>
      stageImagePortable(anchor, parts, ancestorIndex, ancestorId, value, mode),
    );
  if (runtime.mode === 'darwin-arm64') return jobs.map((job) => stageImageDarwin(runtime.access, job));

  const anchors = new Map<string, { fd: number; index: number; id?: string }>();
  const payloads: Buffer[] = [];
  try {
    const options = jobs.map(({ anchor, parts, ancestorIndex, ancestorId, value, mode }) => {
      let inherited = anchors.get(anchor.directory);
      if (!inherited) {
        const fd = openSync(anchor.directory, directoryFlags);
        inherited = { fd, index: 3 + anchors.size };
        anchors.set(anchor.directory, inherited);
        inherited.id = directoryId(fstatSync(fd, { bigint: true }));
      }
      if (inherited.id !== anchor.id) throw directoryChanged();
      const bytes = value === null ? null : Buffer.from(value);
      if (bytes) payloads.push(bytes);
      return { fd: inherited.index, parts, ancestorIndex, ancestorId, mode, size: bytes?.length ?? null };
    });
    const header = Buffer.from(JSON.stringify(options));
    const length = Buffer.alloc(4);
    length.writeUInt32LE(header.length);
    const child = spawnSync(runtime.binary, [helperScript], {
      cwd: runtime.cwd,
      env: runtime.env,
      stdio: ['pipe', 'pipe', 'pipe', ...Array.from(anchors.values(), (entry) => entry.fd)],
      input: Buffer.concat([length, header, ...payloads]),
      encoding: 'utf8',
    });
    if (child.status !== 0) throw stagingFailed();
    const proofs = JSON.parse(child.stdout) as StagingProof[];
    if (proofs.length !== jobs.length) throw stagingFailed();
    return proofs;
  } finally {
    for (const { fd } of anchors.values()) closeSync(fd);
  }
}

export function stageImage(
  parent: string,
  ancestor: DirectoryIdentity,
  workspace: PublicationWorkspace | undefined,
  value: string | null,
  mode: number,
) {
  return stageImages([{ parent, ancestor, value, mode }], workspace)[0];
}
