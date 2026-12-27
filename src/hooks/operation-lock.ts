import { lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sha256, writeAtomic } from '../layout/fs.js';
import { fileIdentity, journalLimit, parseHookJournal, snapshot } from './hook-journal.js';
import { type ExternalHookChange } from './hook-operation.js';
import { assertProtectedVolume, qualifyStagingHelper, type StagingRuntime } from './protected-rename.js';

export interface OperationScope {
  readonly directory: string;
  readonly root?: string;
  readonly pointers: readonly string[];
  readonly targets: readonly string[];
  readonly checkDirectories?: () => void;
  readonly checkPreimages?: () => void;
  readonly checkSource?: () => void;
  readonly checkLocation?: () => void;
}

export function hookOperationPending(scope: Pick<OperationScope, 'directory' | 'pointers'>) {
  return (
    snapshot(path.join(scope.directory, 'pending.json')) !== null ||
    scope.pointers.some((p) => snapshot(p) !== null)
  );
}

export function assertHookOperationIdle(scope: Pick<OperationScope, 'directory' | 'pointers'>) {
  if (hookOperationPending(scope)) throw new Error('Unfinished hook operation');
}

export function workspaceId(scope: OperationScope) {
  const root = scope.root ?? path.dirname(scope.directory);
  const id = fileIdentity(root);
  if (!id || realpathSync(root) !== root) throw new Error('Protected workspace changed');
  return id;
}

export function assertRoot(scope: OperationScope, journal: { version: number; rootId?: string }) {
  if (journal.version === 2 && journal.rootId !== workspaceId(scope))
    throw new Error('Protected workspace changed');
}

function preflight(scope: OperationScope) {
  assertProtectedVolume([...scope.targets, ...scope.pointers, path.join(scope.directory, 'pending.json')]);
  const raw = snapshot(path.join(scope.directory, 'pending.json'));
  if (raw !== null) {
    const saved = JSON.parse(raw);
    if (saved?.journal) {
      if (JSON.parse(saved.reference).pointers[0] !== scope.pointers[0])
        throw new Error('Unfinished hook operation in another workspace');
      assertRoot(scope, saved.journal);
    }
  }
}

export const participantDigest = (id: string) => 'json-sha256:' + sha256(JSON.stringify(id));

// Each target may need a forward and a rollback proof. Bound the exact serialized
// shape with maximum-width stat fields and a SHA-256, including terminal phase growth.
export function writeJournal(
  file: string,
  reference: string,
  participant: string | undefined,
  journal: ReturnType<typeof parseHookJournal>,
  external: readonly ExternalHookChange[] = [],
) {
  const envelope = {
    reference,
    ...(typeof participant === 'string' &&
      JSON.parse(reference).participant === undefined && { participantDigest: participantDigest(participant) }),
    journal,
  };
  const saved = JSON.stringify(envelope);
  const width = '9'.repeat(20);
  const id = width + ':' + width + ':-' + width;
  const proof = { directory: '.layout-XXXXXX', directoryId: id, from: id, fromHash: 'f'.repeat(64) };
  const targets = journal.targets.map((row) => {
    const steps = external.filter((step) => step.files.includes(row.file));
    const maxObserved = steps.map(() => ({ sha256: 'f'.repeat(64) }));
    const retained = steps.some((step) => step.retain?.includes(row.file));
    return {
      ...row,
      ...(steps.length && { observed: maxObserved }),
      ...(retained &&
        Buffer.byteLength(JSON.stringify(row.after)) < Buffer.byteLength(JSON.stringify(maxObserved[0])) && {
          after: maxObserved[0],
        }),
      physical: {
        ...row.physical,
        ...(steps.length && { observed: steps.map(() => id) }),
        after: id,
        restored: id,
        forward: proof,
        undo: proof,
        ancestor: { up: 4096, id },
      },
    };
  });
  const reserved = JSON.stringify({ ...envelope, journal: { ...journal, phase: 'reconciling', targets } });
  if (Buffer.byteLength(saved) > journalLimit || Buffer.byteLength(reserved) > journalLimit)
    throw new Error('Operation exceeds snapshot limit');
  writeAtomic(file, saved, { mode: 0o600 });
}

export function exclusive<T>(scope: OperationScope, run: (journal: string, helper: StagingRuntime) => T): T {
  const { directory, targets, pointers } = scope;
  if (
    path.resolve(directory) !== directory ||
    !pointers.length ||
    pointers.length > 32 ||
    targets.length > 32 ||
    !targets.length
  )
    throw new Error('Invalid operation scope');
  const files = [...targets, ...pointers];
  if (
    new Set(files).size !== files.length ||
    files.some((p) => path.resolve(p) !== p || p === directory || p.startsWith(directory + path.sep))
  )
    throw new Error('Overlapping operation scope');
  scope.checkLocation?.();
  preflight(scope);
  const helper = qualifyStagingHelper();
  return withHookStateLock(directory, () => {
    scope.checkLocation?.();
    return run(path.join(directory, 'pending.json'), helper);
  });
}

export function withHookStateLock<T>(directory: string, run: () => T, moving = false): T {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (
    realpathSync(directory) !== directory ||
    !stat.isDirectory() ||
    (process.platform !== 'win32' && (stat.mode & 0o077 || stat.uid !== process.getuid?.()))
  )
    throw new Error('Private operation directory required');
  const lock = path.join(directory, 'writer.lock');
  const attr = lstatSync(lock, { throwIfNoEntry: false });
  if (attr && (!attr.isFile() || attr.nlink !== 1)) throw new Error('Invalid operation lock');
  const db = new DatabaseSync(lock);
  try {
    // The lock database holds no application data. A move must not strand a path-bound SQLite journal.
    if (moving) db.exec('PRAGMA journal_mode=MEMORY');
    db.exec('BEGIN EXCLUSIVE');
    const result = run();
    if (result instanceof Promise) return result.finally(() => db.close()) as T;
    db.close();
    return result;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function reference(
  scope: OperationScope,
  file: string,
  id: string,
  participant?: string | null,
  rootId?: string,
) {
  return JSON.stringify({
    id,
    journal: file,
    pointers: scope.pointers,
    targets: scope.targets,
    participant,
    rootId,
  });
}

export function withAccountLock<T>(home: string | undefined, scope: OperationScope, run: () => T): T {
  if (!home) return run();
  preflight(scope);
  const project = path.join(path.dirname(scope.pointers[0]), 'transaction');
  return exclusive({ ...scope, directory: project }, () => {
    if (snapshot(path.join(project, 'pending.json')) !== null)
      throw new Error('Unfinished local hook operation');
    return run();
  });
}

export function checkReference(scope: OperationScope, file: string, raw: unknown): string {
  if (typeof raw === 'string') {
    let ref: unknown;
    try {
      ref = JSON.parse(raw);
    } catch {
      throw new Error('Invalid operation pointer');
    }
    if (
      ref &&
      typeof ref === 'object' &&
      'id' in ref &&
      typeof ref.id === 'string' &&
      /^[0-9a-f-]{36}$/.test(ref.id)
    ) {
      const participant = 'participant' in ref ? ref.participant : undefined;
      const rootId = 'rootId' in ref ? ref.rootId : undefined;
      if (
        (rootId === undefined || (typeof rootId === 'string' && /^\d+:\d+:-?\d+$/.test(rootId))) &&
        (participant === undefined ||
          participant === null ||
          (typeof participant === 'string' && participant.length)) &&
        reference(scope, file, ref.id, participant, rootId) === raw
      )
        return raw;
    }
  }
  throw new Error('Recovery scope mismatch');
}

export function findHookOperation(directory: string, pointers: readonly string[]): OperationScope | null {
  const file = path.join(directory, 'pending.json');
  const raw = snapshot(file);
  const pointer = pointers.map(snapshot).find((value) => value !== null);
  if (raw === null && pointer === undefined) return null;
  try {
    const envelope: unknown = raw === null ? null : JSON.parse(raw);
    const encoded =
      envelope && typeof envelope === 'object' && 'reference' in envelope ? envelope.reference : pointer;
    if (typeof encoded !== 'string') throw new Error();
    const ref: unknown = JSON.parse(encoded);
    if (
      !ref ||
      typeof ref !== 'object' ||
      !('pointers' in ref) ||
      !('targets' in ref) ||
      !Array.isArray(ref.pointers) ||
      !Array.isArray(ref.targets) ||
      ![...ref.targets, ...ref.pointers].every((p) => typeof p === 'string' && path.isAbsolute(p))
    )
      throw new Error();
    const scope = { directory, pointers: ref.pointers as string[], targets: ref.targets as string[] };
    checkReference(scope, file, encoded);
    if (pointer !== undefined && pointer !== encoded) {
      // A v1 operation can be interrupted while binding its pointers for upgrade.
      const saved = JSON.parse(encoded),
        current = JSON.parse(checkReference(scope, file, pointer));
      if (
        saved.rootId !== undefined ||
        !current.rootId ||
        JSON.stringify({ ...saved, rootId: current.rootId }) !== pointer
      )
        throw new Error();
    }
    return scope;
  } catch {
    throw new Error('Invalid pending hook operation reference');
  }
}

export function clear(file: string, reference: string, pointers: readonly string[]) {
  for (const p of pointers) {
    const value = snapshot(p);
    if (value === reference) unlinkSync(p);
    else if (value !== null) throw new Error('Unrecognized operation pointer');
  }
  unlinkSync(file);
}

export function orphanPointer(scope: OperationScope, file: string) {
  if (snapshot(file) !== null) return null;
  const refs = scope.pointers.map(snapshot);
  const available = refs
    .filter((ref) => ref !== null)
    .map((raw) => {
      checkReference(scope, file, raw);
      return JSON.parse(raw) as { id: string; participant?: string | null; rootId?: string };
    });
  if (!available.length) return null;
  const decoded = available.find((ref) => ref.rootId !== undefined) ?? available[0];
  const { rootId } = decoded;
  if (rootId !== undefined && workspaceId(scope) !== rootId) throw new Error('Protected workspace changed');
  const reference = JSON.stringify(decoded);
  if (available.some((ref) => JSON.stringify({ ...ref, rootId: ref.rootId ?? rootId }) !== reference))
    throw new Error('Unrecognized operation pointer');
  return { reference, refs, ...decoded };
}
