import { lstatSync, rmdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { sha256 } from '../layout/fs.js';
import {
  assertProtectedVolume,
  protectedRename,
  qualifyStagingHelper,
  stageImage,
  stageImages,
  type PublicationWorkspace,
} from './protected-rename.js';
import {
  ancestor,
  checkSnapshots,
  currentImage,
  digest,
  evidence,
  fileIdentity,
  invalid,
  isImage,
  readHookImage,
  recordImage,
  same,
  stagingRequest,
  UnsafeHookPathError,
  type Journal,
  type JournalTarget,
  type PhysicalImages,
} from './target-image.js';
export {
  checkSnapshots,
  digest,
  fileIdentity,
  journalLimit,
  newHookJournal,
  parseHookJournal,
  readHookImage,
  snapshot,
  UnsafeHookPathError,
} from './target-image.js';
export type { Journal, TargetChange } from './target-image.js';
export type { ExternalHookChange } from './hook-operation.js';

export function checkHostPath(root: string, accountHome: string | undefined, file: string) {
  const base = [root, accountHome].find((dir) => dir && file.startsWith(path.join(dir, path.sep)));
  if (!base || path.resolve(file) !== file) throw new UnsafeHookPathError('Unsafe host hook path');
  let current = base;
  for (const part of ['', ...path.relative(base, file).split(path.sep)]) {
    current = path.join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (
      (current === file ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) ||
      (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0))
    )
      throw new UnsafeHookPathError('Unsafe host hook path');
  }
  return base;
}

// The released journal still owns the recovery decision until this compact v2
// checkpoint is published. Only the desired bytes need a durable staging slot.
export function upgradeLegacyTargets(
  rows: readonly JournalTarget[],
  rollback: boolean,
  workspace: PublicationWorkspace,
) {
  const targets = rows.map((row) => {
    const source = readHookImage(row.file);
    if (
      !same(source.bytes, row.before) &&
      !same(source.bytes, row.after) &&
      !(rollback && row.observed?.some((value) => same(value, source.bytes)))
    )
      throw new Error('Protected target has an unrecognized value');
    const desired = rollback ? row.before : row.after;
    if (desired !== null && typeof desired !== 'string') return invalid();
    const physical: PhysicalImages = { before: source.id, ancestor: ancestor(row.file), observed: [] };
    return {
      source,
      desired,
      row: { file: row.file, before: digest(source.bytes), after: digest(desired), physical },
    };
  });
  const changed = targets.filter(({ source, desired }) => source.bytes !== desired);
  const staged = stageImages(
    changed.map(({ row, desired }) => stagingRequest(row, row.physical, desired)),
    workspace,
  );
  for (const [index, { row, source }] of changed.entries()) {
    recordImage(row.physical, 'after', source, staged[index]);
    if (!evidence(row, 'after')?.prepared) throw new Error('Protected target changed');
  }
  checkSnapshots(
    targets.map((t) => t.row),
    'before',
  );
  return targets.map((t) => t.row);
}

function assertUnchanged(row: JournalTarget, source: ReturnType<typeof readHookImage>) {
  const confirmed = currentImage(row);
  if (confirmed.id !== source.id || confirmed.bytes !== source.bytes)
    throw new Error('Protected target changed');
}

function writeTarget(
  row: JournalTarget,
  direction: 'before' | 'after',
  checkpoint: (() => void) | undefined,
  check: (image: ReturnType<typeof readHookImage>) => void,
  workspace?: PublicationWorkspace,
) {
  assertProtectedVolume([row.file]);
  const source = currentImage(row);
  check(source);
  const value = row[direction];
  const parent = path.dirname(row.file);
  const p =
    row.physical ?? ({ before: source.id, observed: [], ancestor: ancestor(row.file) } as PhysicalImages);
  const record = direction === 'after' ? 'forward' : 'undo';
  if (!p[record]) {
    const request = stagingRequest(row, p, value);
    const staged = stageImage(request.parent, request.ancestor, workspace, request.value, request.mode);
    assertUnchanged(row, source);
    recordImage(p, direction, source, staged);
    if (row.physical) {
      if (!checkpoint) throw new Error('Missing publication checkpoint');
      checkpoint();
    }
  }
  const tracked = { ...row, physical: p };
  const proof = p[record]!;
  const staged = evidence(tracked, direction)!;
  check(currentImage(row));
  if (
    !staged.prepared ||
    source.id !== proof.from ||
    (source.bytes === null ? null : sha256(source.bytes)) !== proof.fromHash
  )
    throw new Error('Protected target changed');
  const within = workspace && path.relative(workspace.directory, row.file);
  const anchor =
    workspace && within && within !== '..' && !within.startsWith('..' + path.sep)
      ? workspace
      : { directory: parent, id: p.ancestor.id };
  if (value === null) protectedRename(row.file, staged.slot, false, anchor);
  else protectedRename(staged.slot, row.file, source.id !== null, anchor);
  if (!evidence(tracked, direction)!.finished || !isImage(tracked, currentImage(tracked), direction))
    throw new Error('Protected hook publication conflict in ' + staged.dir);
  if (!row.physical) cleanJournalTemporaries({ version: 1, phase: 'committed', targets: [tracked] });
}

function writeTargets(
  rows: readonly JournalTarget[],
  direction: 'before' | 'after',
  checkpoint: (() => void) | undefined,
  check: (row: JournalTarget, image: ReturnType<typeof readHookImage>) => void,
  workspace?: PublicationWorkspace,
) {
  if (!rows.length) return;
  if (checkpoint && (workspace?.helper ?? qualifyStagingHelper()).mode === 'helper') {
    const record = direction === 'after' ? 'forward' : 'undo';
    const jobs = rows.flatMap((row) => {
      const { physical } = row;
      if (!physical || physical[record]) return [];
      assertProtectedVolume([row.file]);
      const source = currentImage(row);
      check(row, source);
      return [{ row, physical, source, request: stagingRequest(row, physical, row[direction]) }];
    });
    const proofs = stageImages(
      jobs.map((job) => job.request),
      workspace,
    );
    // The helper creates every slot up front. A restart after the first rename must recover all of them.
    for (const [index, { row, physical, source }] of jobs.entries()) {
      assertUnchanged(row, source);
      recordImage(physical, direction, source, proofs[index]);
    }
    if (jobs.length) checkpoint();
  }
  for (const row of rows) writeTarget(row, direction, checkpoint, (image) => check(row, image), workspace);
}

export function checkJournalTemporaries(journal: Journal, terminal = false) {
  for (const row of journal.targets) {
    evidence(row, 'after', terminal);
    evidence(row, 'before', terminal);
  }
}

export function cleanJournalTemporaries(journal: Journal) {
  checkJournalTemporaries(journal, true);
  for (const row of journal.targets)
    for (const direction of ['before', 'after'] as const) {
      const saved = evidence(row, direction, true);
      if (saved && fileIdentity(saved.dir) !== null) {
        if (fileIdentity(saved.slot) !== null) unlinkSync(saved.slot);
        rmdirSync(saved.dir);
      }
    }
}

function latestMatches(row: JournalTarget, current: ReturnType<typeof currentImage>) {
  if (!row.observed?.length) return isImage(row, current, 'before');
  return (
    same(current.bytes, row.observed.at(-1)!) && (!row.physical || current.id === row.physical.observed.at(-1))
  );
}

export function checkLatest(targets: readonly JournalTarget[]) {
  for (const row of targets)
    if (!latestMatches(row, currentImage(row))) throw new Error('Protected target changed');
}

export function applyTargets(journal: Journal, checkpoint?: () => void, workspace?: PublicationWorkspace) {
  if (journal.phase !== 'pending') throw new Error('Operation is terminal');
  checkLatest(journal.targets);
  const rows = journal.targets.filter(
    (row) => !same(row.observed?.length ? row.observed.at(-1)! : row.before, row.after),
  );
  writeTargets(
    rows,
    'after',
    checkpoint,
    (row, image) => {
      if (!latestMatches(row, image)) throw new Error('Protected target changed');
    },
    workspace,
  );
  checkSnapshots(journal.targets, 'after');
}

export function finishReconciliation(
  journal: Journal,
  checkpoint?: () => void,
  workspace?: PublicationWorkspace,
) {
  if (journal.phase !== 'reconciling') throw new Error('Operation is not a reconciliation');
  const pending = (row: JournalTarget) => {
    const current = currentImage(row);
    if (isImage(row, current, 'after')) return false;
    if (!isImage(row, current, 'before')) throw new Error('Protected target has an unrecognized value');
    return true;
  };
  const rows = journal.targets.filter(pending);
  checkJournalTemporaries(journal);
  writeTargets(
    rows,
    'after',
    checkpoint,
    (row, image) => {
      if (!isImage(row, image, 'before')) throw new Error('Protected target changed');
    },
    workspace,
  );
  checkSnapshots(journal.targets, 'after');
}

export function rollbackTargets(journal: Journal, checkpoint?: () => void, workspace?: PublicationWorkspace) {
  if (journal.phase !== 'pending') throw new Error('Operation is terminal');
  const pending = (row: JournalTarget, current = currentImage(row)) => {
    if (isImage(row, current, 'before')) return false;
    const observed = row.observed?.some(
      (bytes, i) => same(bytes, current.bytes) && (!row.physical || row.physical.observed[i] === current.id),
    );
    if (!isImage(row, current, 'after') && !observed)
      throw new Error('Protected target has an unrecognized value');
    return true;
  };
  const rows = [...journal.targets.filter((row) => pending(row))].reverse();
  checkJournalTemporaries(journal);
  writeTargets(
    rows,
    'before',
    checkpoint,
    (row, image) => {
      if (!pending(row, image)) throw new Error('Protected target changed');
    },
    workspace,
  );
  checkSnapshots(journal.targets, 'before');
}
