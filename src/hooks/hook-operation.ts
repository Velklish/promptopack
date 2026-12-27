import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { writeAtomic } from '../layout/fs.js';
import {
  applyTargets,
  checkLatest,
  checkSnapshots,
  cleanJournalTemporaries,
  digest,
  newHookJournal,
  parseHookJournal,
  readHookImage,
  rollbackTargets,
  snapshot,
  type TargetChange,
} from './hook-journal.js';
import {
  assertHookOperationIdle,
  assertRoot,
  clear,
  exclusive,
  reference,
  workspaceId,
  writeJournal,
  type OperationScope,
} from './operation-lock.js';
import { type StagingRuntime } from './protected-rename.js';
export {
  assertHookOperationIdle,
  findHookOperation,
  hookOperationPending,
  withAccountLock,
  withHookStateLock,
} from './operation-lock.js';
export type { OperationScope } from './operation-lock.js';
export {
  inspectOrphanedHookOperation,
  reconcileOrphanedHookOperation,
  recoverHookOperation,
  recoverWithParticipant,
} from './operation-recovery.js';

export interface ExternalHookChange {
  readonly files: readonly string[];
  readonly retain?: readonly string[];
  readonly run: () => number | null;
  readonly verify: (
    before: readonly (string | null)[],
    after: readonly (string | null)[],
    exit: number | null,
  ) => boolean;
  readonly verifyFailure?: (before: readonly (string | null)[], after: readonly (string | null)[]) => boolean;
}

export interface WorkspaceParticipant {
  readonly id: string;
  stage(operationId: string): Promise<void>;
  beforeCommit?(operationId: string): Promise<void>;
  verifyReconciliation?(operationId: string, proofSha256: string): Promise<void>;
  finish(operationId: string, decision: 'commit' | 'rollback'): Promise<void>;
}

function* commit(
  file: string,
  scope: OperationScope,
  helper: StagingRuntime,
  changes: readonly TargetChange[],
  external: readonly ExternalHookChange[],
  peer?: WorkspaceParticipant,
): Generator<Promise<void>, void> {
  const id = randomUUID();
  const rootId = workspaceId(scope);
  const ref = reference(scope, file, id, peer?.id ?? null, rootId);
  assertHookOperationIdle(scope);
  scope.checkPreimages?.();
  let journal = newHookJournal(changes, scope.targets, 'staging', rootId);
  const anchor = { helper, directory: scope.root ?? path.dirname(scope.directory), id: journal.rootId! };
  if (
    changes.some((c) => c.observed) ||
    external.length > 4 ||
    external.some(
      (step) =>
        !step.files.length ||
        new Set(step.files).size !== step.files.length ||
        step.files.some((f) => !scope.targets.includes(f)) ||
        step.retain?.some((f) => !step.files.includes(f)),
    )
  )
    throw new Error('Invalid external step scope');
  checkSnapshots(journal.targets, 'before');
  scope.checkPreimages?.();
  const save = (phase: typeof journal.phase) => {
    journal = { ...journal, phase };
    assertRoot(scope, journal);
    writeJournal(file, ref, peer?.id, journal, external);
  };
  save('staging');
  for (const p of scope.pointers) writeAtomic(p, ref, { mode: 0o600 });
  try {
    if (peer) {
      yield peer.stage(id);
      scope.checkSource?.();
      scope.checkPreimages?.();
    }
    checkLatest(journal.targets);
    const writes = external.length > 0 || changes.some((row) => row.before !== row.after);
    if (writes) save('pending');
    for (const step of external) {
      checkLatest(journal.targets);
      const preimages = step.files.map(readHookImage);
      const before = preimages.map((image) => image.bytes);
      const exit = step.run();
      const published = step.files.map(readHookImage);
      const after = published.map((image) => image.bytes);
      checkLatest(journal.targets.filter((row) => !step.files.includes(row.file)));
      const confirmed = step.verify(before, after, exit);
      if (!confirmed && !(exit !== null && exit !== 0 && step.verifyFailure?.(before, after)))
        throw new Error('External hook step not confirmed');
      journal = {
        ...journal,
        targets: journal.targets.map((row) => {
          const i = step.files.indexOf(row.file);
          if (i < 0) return row;
          const id = published[i].id;
          if (before[i] === after[i] && preimages[i].id === id) return row;
          row.physical!.observed.push(id);
          const observed = digest(after[i]);
          return {
            ...row,
            observed: [...(row.observed ?? []), observed],
            after: step.retain?.includes(row.file) ? observed : row.after,
          };
        }),
      };
      save('pending');
      scope.checkDirectories?.();
      if (!confirmed) throw new Error('External hook step failed');
    }
    if (writes) applyTargets(journal, () => save('pending'), anchor);
    if (peer?.beforeCommit) yield peer.beforeCommit(id);
    scope.checkSource?.();
    scope.checkDirectories?.();
    if (!writes) scope.checkPreimages?.();
    checkSnapshots(journal.targets, 'after');
  } catch (error) {
    // Reload the published checkpoint: an unrecorded external value is never authority for rollback.
    assertRoot(scope, journal);
    const persisted = JSON.parse(snapshot(file)!);
    if (
      persisted?.reference !== ref ||
      (persisted.participant ?? JSON.parse(ref).participant ?? undefined) !== peer?.id ||
      persisted.journal?.version !== 2
    )
      throw new Error('Recovery scope mismatch');
    journal = parseHookJournal(JSON.stringify(persisted.journal), scope.targets);
    if (journal.phase !== 'staging') {
      scope.checkDirectories?.();
      rollbackTargets(journal, () => save('pending'), anchor);
      save('aborted');
    }
    if (peer) yield peer.finish(id, 'rollback');
    assertRoot(scope, journal);
    cleanJournalTemporaries(journal);
    clear(file, ref, scope.pointers);
    throw error;
  }
  save('committed');
  if (peer) yield peer.finish(id, 'commit');
  assertRoot(scope, journal);
  cleanJournalTemporaries(journal);
  clear(file, ref, scope.pointers);
}

export async function drive(steps: Generator<Promise<void>, void>) {
  let step = steps.next();
  while (!step.done) {
    try {
      await step.value;
    } catch (err) {
      step = steps.throw(err);
      continue;
    }
    step = steps.next();
  }
}

export function commitHookOperation(
  scope: OperationScope,
  changes: readonly TargetChange[],
  external: readonly ExternalHookChange[] = [],
) {
  exclusive(scope, (file, helper) => commit(file, scope, helper, changes, external).next());
}

export function commitWithParticipant(
  scope: OperationScope,
  changes: readonly TargetChange[],
  external: readonly ExternalHookChange[],
  participant: WorkspaceParticipant,
) {
  if (!participant.id || typeof participant.stage !== 'function' || typeof participant.finish !== 'function')
    throw new TypeError('Invalid workspace transaction participant');
  return exclusive(scope, (file, helper) => drive(commit(file, scope, helper, changes, external, participant)));
}
