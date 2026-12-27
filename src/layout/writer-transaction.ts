import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  statSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import { isInnerRelPath, toPosix } from './fs.js';
import type { TransactionOptions, Writer } from './writer.js';

type FileImage = { bytes: Buffer; mode: number | null; id?: string };

export type WrittenFile = FileImage & { kind: 'file'; fd?: number };

export type CreatedDirectory = { kind: 'directory'; stat: BigIntStats; paths: string[] };

export type ExpectedOutput = WrittenFile | CreatedDirectory | null | undefined;

type ParentDirectory = { dev: bigint; ino: bigint; mode: bigint };

export type StagedParent = {
  dir: string;
  destination: string;
  backup: string;
  original: ParentDirectory;
  entry: ParentDirectory;
  verified: boolean;
};

export type ParentPrune = {
  dirs: Map<string, ParentDirectory>;
  moves: StagedParent[];
  base: string;
  stage?: ParentDirectory & { path: string };
  checkPath(relative: string): void;
};

export const entryId = ({ dev, ino }: Pick<ParentDirectory, 'dev' | 'ino'>) => `${dev}:${ino}`;

export function sameDirectory(
  current: BigIntStats | undefined,
  before: ParentDirectory,
): current is BigIntStats {
  return !!current && current.isDirectory() && current.dev === before.dev && current.ino === before.ino;
}

export function cleanParentStage(prune: ParentPrune | undefined, published: boolean) {
  const stage = prune?.stage;
  if (!prune || !stage) return;
  try {
    if (!sameDirectory(lstatSync(stage.path, { bigint: true }), stage)) return;
    if (published)
      for (const { backup, entry } of prune.moves) {
        try {
          if (sameDirectory(lstatSync(backup, { bigint: true }), entry)) rmdirSync(backup);
        } catch {
          // Keep a staged directory if it is no longer empty.
        }
      }
    rmdirSync(stage.path);
  } catch {
    // Keep an incomplete rollback's staging available for recovery.
  }
}

export function matchesImage(file: string, image: FileImage | WrittenFile | null) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!image) return !stat;
  if (
    !stat?.isFile() ||
    stat.nlink !== 1n ||
    (image.mode !== null && (stat.mode & 0o7777n) !== BigInt(image.mode))
  )
    return false;
  if (image.id !== undefined && entryId(stat) !== image.id) return false;
  const fd = 'kind' in image ? image.fd : undefined;
  if (fd === undefined) return readFileSync(file).equals(image.bytes);
  const opened = fstatSync(fd, { bigint: true });
  if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== BigInt(image.bytes.length))
    return false;
  const content = Buffer.alloc(image.bytes.length);
  for (let offset = 0; offset < content.length; ) {
    const read = readSync(fd, content, offset, content.length - offset, offset);
    if (!read) return false;
    offset += read;
  }
  return content.equals(image.bytes);
}
export async function transact<T>(
  writer: Writer,
  extraPaths: string[],
  apply: () => Promise<T>,
  { commitBindings, atomic, checkRollbackPath }: TransactionOptions = {},
) {
  const root = path.resolve(writer.root);
  const prunePathCheck = process.platform !== 'win32' ? checkRollbackPath : undefined;
  const parentOptions = { bigint: true, throwIfNoEntry: false } as const;
  const initialRootEntry = prunePathCheck ? lstatSync(root, parentOptions) : undefined;
  const readParent = (dir: string) => {
    const entry = lstatSync(dir, parentOptions);
    if (dir !== root || !entry) return entry;
    // The public writer accepts a symlink root. Check the link before looking up its target.
    if (
      initialRootEntry &&
      (entry.isSymbolicLink() !== initialRootEntry.isSymbolicLink() ||
        entryId(entry) !== entryId(initialRootEntry))
    )
      return undefined;
    return entry.isSymbolicLink() ? statSync(dir, parentOptions) : entry;
  };
  function* parentsOf(abs: string) {
    for (
      let dir = path.dirname(abs);
      dir === root || isInnerRelPath(path.relative(root, dir));
      dir = path.dirname(dir)
    ) {
      yield dir;
      if (dir === root) break;
    }
  }
  const dirs = [...writer.replacedDirs]
    .map((rel) => {
      const abs = path.join(writer.root, rel);
      const stat =
        process.platform !== 'win32' || checkRollbackPath ? lstatSync(abs, { bigint: true }) : undefined;
      const mode = process.platform !== 'win32' && stat ? Number(stat.mode & 0o7777n) : null;
      return {
        rel: toPosix(path.relative(root, abs)),
        abs,
        mode,
        id: stat?.isDirectory() ? entryId(stat) : undefined,
      };
    })
    .sort((a, b) => a.abs.split(path.sep).length - b.abs.split(path.sep).length);
  const paths = new Set([
    ...writer.staged.map((s) => s.rel),
    ...Object.keys(writer.old.files as object).filter((rel) => !writer.released.has(rel)),
    ...extraPaths,
  ]);
  const saved = [...paths]
    .filter((rel) => !writer.group(rel) && isInnerRelPath(rel))
    .map((rel) => {
      const abs = path.join(writer.root, rel);
      const stat = existsSync(abs) ? lstatSync(abs, { bigint: true }) : undefined;
      const mode = process.platform !== 'win32' && stat?.isFile() ? Number(stat.mode & 0o7777n) : null;
      const id = prunePathCheck && stat?.isFile() ? entryId(stat) : undefined;
      return { rel, abs, bytes: stat && !writer.replacedDirs.has(rel) ? readFileSync(abs) : null, mode, id };
    });
  const initialParents = new Map<string, string | undefined>();
  if (checkRollbackPath)
    for (const { abs } of [...dirs, ...saved]) {
      for (const dir of parentsOf(abs)) {
        if (initialParents.has(dir)) break;
        try {
          const current = readParent(dir);
          initialParents.set(dir, current?.isDirectory() ? entryId(current) : undefined);
        } catch {
          // A planned output can replace a file with a directory tree.
          initialParents.set(dir, undefined);
        }
      }
    }
  writer.commitBindings = commitBindings;
  writer.deferred = true;
  const writes = checkRollbackPath ? (writer.ownershipWrites = new Map<string, ExpectedOutput>()) : undefined;
  if (writes) {
    // Include lookup spellings that may resolve to a directory created by this transaction.
    for (const dir of initialParents.keys()) writes.set(dir, undefined);
    for (const { abs } of dirs) writes.set(abs, undefined);
  }
  writer.pendingParents = prunePathCheck
    ? { dirs: new Map(), moves: [], base: atomic?.stagingDir ?? writer.root, checkPath: prunePathCheck }
    : undefined;
  const pendingParents = writer.pendingParents;
  let applied = false;
  let result;
  try {
    result = await apply();
    applied = true;
  } catch (error) {
    writer.sources?.rollback();
    writer.layout?.rollback();
    const conflicts = new Set<string>();
    const conflictingOutputs = new Set<string>();
    const blockedParents = new Set(
      pendingParents?.moves.filter((move) => !move.verified).map((move) => entryId(move.original)),
    );
    const replacedDirIds = new Map(dirs.map(({ abs, id }) => [abs, id]));
    const replacedById = new Map(dirs.filter((dir) => dir.id !== undefined).map(({ abs, id }) => [id, abs]));
    const restoredParentIds = new Map<string, string>();
    const recordConflict = (rel: string, abs: string) => {
      conflicts.add(rel);
      const expected = writes?.get(abs);
      for (const file of expected?.kind === 'directory' ? expected.paths : [abs]) {
        conflictingOutputs.add(file);
        const id = replacedDirIds.get(file);
        if (id !== undefined) blockedParents.add(id);
      }
    };
    const matchesParent = (dir: string, original: string, expected = original) => {
      if (blockedParents.has(original)) return false;
      try {
        const current = readParent(dir);
        if (current?.isDirectory() && entryId(current) === expected) return true;
      } catch {
        // An inaccessible parent is unsafe to restore through.
      }
      blockedParents.add(original);
      return false;
    };
    const unchangedParents = (abs: string) => {
      if (!pendingParents && !conflictingOutputs.size) return true;
      let unchanged = true;
      for (const dir of parentsOf(abs)) {
        const before = pendingParents?.dirs.get(dir);
        const prunedId = before && entryId(before);
        if (prunedId !== undefined && !matchesParent(dir, prunedId)) unchanged = false;
        const original = initialParents.get(dir);
        if (conflictingOutputs.has(dir) || (original !== undefined && blockedParents.has(original))) {
          unchanged = false;
          continue;
        }
        if (!prunePathCheck || original === undefined) continue;
        // Explicit replacements can pass through absence, a new tree, and restoration.
        let expected = restoredParentIds.get(original);
        if (expected === undefined) {
          const replacement = replacedById.get(original);
          const written = replacement === undefined ? undefined : writes?.get(replacement);
          if (written === undefined) expected = original;
          else if (written?.kind === 'directory') expected = entryId(written.stat);
        }
        if (expected === undefined) unchanged = false;
        else if (expected !== prunedId && !matchesParent(dir, original, expected)) {
          recordConflict(toPosix(path.relative(root, dir)) || '.', dir);
          unchanged = false;
        }
      }
      return unchanged;
    };
    if (pendingParents) {
      // A staged parent is expected to be missing until its entry is returned.
      const staged = new Set(pendingParents.moves.map(({ original }) => entryId(original)));
      for (const [dir, before] of pendingParents.dirs) {
        const id = entryId(before);
        if (!staged.has(id)) matchesParent(dir, id);
      }
    }
    const createdDirs = [...writer.createdDirs].sort((a, b) => b.length - a.length);
    const checkCreatedDirectory = (dir: string, expected: CreatedDirectory) => {
      const rel = toPosix(path.relative(root, dir));
      try {
        checkRollbackPath?.(rel);
        const current = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
        if (sameDirectory(current, expected.stat) && current.mode === expected.stat.mode) return true;
      } catch {
        // An inaccessible directory cannot be verified.
      }
      recordConflict(rel, dir);
      return false;
    };
    const blockedPath = (abs: string) => {
      if (conflictingOutputs.has(abs)) return true;
      for (const dir of parentsOf(abs)) if (conflictingOutputs.has(dir)) return true;
      return false;
    };
    // Check the whole created tree before treating any descendant file as ours.
    if (writes)
      for (const dir of [...createdDirs].reverse()) {
        const expected = writes.get(dir);
        if (expected?.kind === 'directory' && !blockedPath(dir)) checkCreatedDirectory(dir, expected);
      }
    const mayRestore = ({ rel, abs, bytes, mode, id }: (typeof saved)[number]) => {
      if (!writes) return true;
      const written = writes.get(abs);
      if (written === undefined || written?.kind === 'directory' || blockedPath(abs)) return false;
      try {
        if (!unchangedParents(abs)) {
          if (!blockedPath(abs)) recordConflict(rel, abs);
          return false;
        }
        checkRollbackPath?.(rel);
        if (bytes !== null && matchesImage(abs, { bytes, mode, id: written === null ? id : written.id }))
          return false;
        if (matchesImage(abs, written)) return true;
      } catch {
        // An unreadable destination is not evidence that this operation still owns it.
      }
      recordConflict(rel, abs);
      return false;
    };
    for (const entry of saved) {
      const { abs, bytes } = entry;
      if (bytes !== null || (writes && writes.get(abs)?.kind !== 'file')) continue;
      if (mayRestore(entry) && existsSync(abs) && !lstatSync(abs).isDirectory()) writer.removeOutput(abs);
    }
    for (const dir of createdDirs) {
      const relative = toPosix(path.relative(root, dir));
      const expected = writes?.get(dir);
      try {
        if (writes) {
          if (expected?.kind !== 'directory' || blockedPath(dir) || !checkCreatedDirectory(dir, expected))
            continue;
          if (!unchangedParents(dir)) {
            recordConflict(relative, dir);
            continue;
          }
        }
        rmdirSync(dir);
        if (expected?.kind === 'directory') for (const file of expected.paths) writes?.set(file, null);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (writes) recordConflict(relative, dir);
        else if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw e;
      }
    }
    const blockedStage: StagedParent[] = [];
    if (pendingParents?.stage) {
      const stage = pendingParents.stage;
      for (const move of [...pendingParents.moves].reverse()) {
        const { dir, destination, backup, original, entry } = move;
        const rel = toPosix(path.relative(writer.root, dir));
        try {
          const parentsUnchanged = unchangedParents(dir);
          pendingParents.checkPath(rel);
          if (parentsUnchanged && sameDirectory(lstatSync(stage.path, { bigint: true }), stage)) {
            const staged = lstatSync(backup, { bigint: true });
            if (
              staged.dev === entry.dev &&
              staged.ino === entry.ino &&
              staged.mode === entry.mode &&
              !lstatSync(destination, { throwIfNoEntry: false })
            ) {
              renameSync(backup, destination);
              continue;
            }
          }
        } catch {
          // Leave the staged entry in place if its destination changed.
        }
        recordConflict(rel, dir);
        blockedStage.push(move);
        blockedParents.add(entryId(original));
      }
    }
    const mayRestoreDir = (abs: string) => !conflictingOutputs.has(abs) && unchangedParents(abs);
    const restoredDirs: typeof dirs = [];
    for (const dir of dirs) {
      const { rel, abs, mode, id } = dir;
      if (!mayRestoreDir(abs) || (writes && writes.get(abs) === undefined)) continue;
      if (writes) {
        // A previously removed path must remain absent or have been cleared by rollback.
        let absent = false;
        try {
          checkRollbackPath?.(rel);
          absent = writes.get(abs) === null && matchesImage(abs, null) === true;
        } catch {
          // An inaccessible destination cannot be confirmed absent.
        }
        if (!absent) {
          recordConflict(rel, abs);
          continue;
        }
      }
      const created = mkdirSync(abs, { recursive: true, mode: 0o700 });
      if (writes && !created) {
        recordConflict(rel, abs);
        continue;
      }
      // The umask can remove owner permissions needed to restore descendants.
      if (created && mode !== null) chmodSync(abs, 0o700);
      if (prunePathCheck && id !== undefined)
        restoredParentIds.set(id, entryId(lstatSync(abs, { bigint: true })));
      restoredDirs.push(dir);
    }
    for (const entry of saved) {
      const { rel, abs, bytes, mode } = entry;
      if (bytes === null || !mayRestore(entry)) continue;
      const secure = atomic?.paths.has(rel) ? atomic : undefined;
      const restoredMode = secure && !secure.restoreOriginalMode ? 0o600 : mode;
      const written = writes?.get(abs);
      const sameBytes = writes
        ? written?.kind === 'file' && written.bytes.equals(bytes)
        : existsSync(abs) && readFileSync(abs).equals(bytes);
      if (!sameBytes) {
        mkdirSync(path.dirname(abs), { recursive: true });
        writer.configuration.atomicWrite(abs, bytes, { mode: restoredMode, stagingDir: secure?.stagingDir });
      } else if (mode !== null && restoredMode !== null) {
        const now = lstatSync(abs);
        if (now.isFile() && (now.mode & 0o7777) !== mode) chmodSync(abs, restoredMode);
      }
    }
    for (const { abs, mode } of restoredDirs.reverse())
      if (mode !== null && mayRestoreDir(abs)) chmodSync(abs, mode);
    if (conflicts.size) {
      const staged = blockedStage.map(
        ({ dir, backup }) => `${toPosix(path.relative(writer.root, dir))} (${backup})`,
      );
      const stage = staged.length ? `. Staged paths: ${staged.join(', ')}` : '';
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}. Manual recovery required for layout outputs changed during rollback: ${[...conflicts].join(', ')}${stage}`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    writer.deferred = false;
    writer.createdDirs.clear();
    writer.ownershipWrites = undefined;
    writer.pendingParents = undefined;
    for (const fd of writer.ownershipReadFds) closeSync(fd);
    writer.ownershipReadFds.clear();
    if (!applied) cleanParentStage(pendingParents, false);
  }
  try {
    writer.sources?.finalize();
    writer.layout?.finalize();
    return result;
  } finally {
    cleanParentStage(pendingParents, true);
  }
}

export function stageEmptyParents(root: string, prune: ParentPrune) {
  // Moving empty children first makes their empty parents eligible in the same pass.
  for (const [dir, before] of [...prune.dirs].sort(([a], [b]) => b.length - a.length)) {
    const rel = toPosix(path.relative(root, dir));
    let destination = dir;
    try {
      prune.checkPath(rel);
      const current = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
      if (!sameDirectory(current, before) || current.mode !== before.mode || readdirSync(dir).length) continue;
      // Use the spelling stored on disk when an ownership path uses a case alias.
      const parent = path.dirname(dir),
        basename = path.basename(dir);
      try {
        const names = readdirSync(parent);
        const name = names.includes(basename)
          ? basename
          : names.find((name) =>
              sameDirectory(
                lstatSync(path.join(parent, name), { bigint: true, throwIfNoEntry: false }),
                before,
              ),
            );
        if (name === undefined) continue;
        destination = path.join(parent, name);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // A searchable parent may deny listing while still allowing access by name.
        if (code !== 'EACCES' && code !== 'EPERM') throw error;
      }
    } catch {
      continue;
    }
    if (!prune.stage) {
      try {
        const stagingPath = mkdtempSync(path.join(path.resolve(prune.base), '.layout-prune-'));
        const stat = lstatSync(stagingPath, { bigint: true });
        prune.stage = { path: stagingPath, dev: stat.dev, ino: stat.ino, mode: stat.mode };
        if (!stat.isDirectory() || (stat.mode & 0o077n) !== 0n) break;
      } catch {
        break;
      }
    }
    const stage = prune.stage,
      backup = path.join(stage.path, String(prune.moves.length));
    try {
      if (stage.dev !== before.dev || !sameDirectory(lstatSync(stage.path, { bigint: true }), stage)) continue;
      const current = lstatSync(destination, { bigint: true, throwIfNoEntry: false });
      if (!sameDirectory(current, before) || current.mode !== before.mode || readdirSync(destination).length)
        continue;
      renameSync(destination, backup);
    } catch {
      // A failed move, including EXDEV, leaves the directory in place.
      continue;
    }
    const move = { dir, destination, backup, original: before, entry: before, verified: false };
    prune.moves.push(move);
    const current = lstatSync(backup, { bigint: true });
    move.entry = current;
    move.verified =
      sameDirectory(current, before) && current.mode === before.mode && readdirSync(backup).length === 0;
    if (!move.verified) {
      throw new Error(`Layout directory changed during pruning: ${rel}`);
    }
  }
}
