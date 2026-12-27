import path from 'node:path';
import { sha256, writeAtomic } from '../layout/fs.js';
import {
  checkJournalTemporaries,
  checkSnapshots,
  cleanJournalTemporaries,
  finishReconciliation,
  newHookJournal,
  parseHookJournal,
  rollbackTargets,
  snapshot,
  type TargetChange,
  upgradeLegacyTargets,
} from './hook-journal.js';
import { drive, type WorkspaceParticipant } from './hook-operation.js';
import {
  assertRoot,
  checkReference,
  clear,
  exclusive,
  type OperationScope,
  orphanPointer,
  participantDigest,
  reference,
  workspaceId,
  writeJournal,
} from './operation-lock.js';
import { type StagingRuntime } from './protected-rename.js';

export function inspectOrphanedHookOperation(scope: OperationScope) {
  const orphan = orphanPointer(scope, path.join(scope.directory, 'pending.json'));
  return orphan && { id: orphan.id, participant: orphan.participant };
}

interface ReconciliationProof {
  operationId: string;
  participantSha256?: string;
}

function* reconcile(
  file: string,
  scope: OperationScope,
  helper: StagingRuntime,
  changes: readonly TargetChange[],
  proof?: ReconciliationProof,
  peer?: WorkspaceParticipant,
): Generator<Promise<void>, void> {
  const orphan = orphanPointer(scope, file);
  if (!orphan || changes.some((change) => change.observed))
    throw new Error('Reconciliation requires a missing journal and surviving operation pointer');
  const { refs, id, participant } = orphan;
  const rootId = orphan.rootId ?? workspaceId(scope);
  const bound = reference(scope, file, id, participant, rootId);
  if (proof && (proof.operationId !== id || participant === undefined))
    throw new Error('Reconciliation operation proof does not match');
  if ((peer?.id ?? null) !== (participant ?? null))
    throw new Error('Reconciliation requires the original transaction participant');
  const journal = newHookJournal(changes, scope.targets, 'reconciling', rootId);
  checkSnapshots(journal.targets, 'before');
  const anchor = { helper, directory: scope.root ?? path.dirname(scope.directory), id: journal.rootId! };
  if (peer) {
    if (!peer.verifyReconciliation || !proof?.participantSha256)
      throw new Error('Reconciliation requires verified participant evidence');
    yield peer.verifyReconciliation(id, proof.participantSha256);
    if (orphanPointer(scope, file)?.reference !== orphan.reference)
      throw new Error('Reconciliation operation pointer changed');
    checkSnapshots(journal.targets, 'before');
  }
  const save = (phase: 'reconciling' | 'committed') => {
    assertRoot(scope, journal);
    writeJournal(file, bound, peer?.id, { ...journal, phase });
  };
  assertRoot(scope, journal);
  for (const [i, pointer] of scope.pointers.entries())
    if (refs[i] !== null && refs[i] !== bound) writeAtomic(pointer, bound, { mode: 0o600 });
  save('reconciling');
  scope.pointers.forEach((pointer, i) => {
    if (refs[i] === null) writeAtomic(pointer, bound, { mode: 0o600 });
  });
  finishReconciliation(journal, () => save('reconciling'), anchor);
  save('committed');
  if (peer) yield peer.finish(id, 'commit');
  assertRoot(scope, journal);
  cleanJournalTemporaries(journal);
  clear(file, bound, scope.pointers);
}

export function reconcileOrphanedHookOperation(
  scope: OperationScope,
  changes: readonly TargetChange[],
  proof?: ReconciliationProof,
  peer?: WorkspaceParticipant,
) {
  return exclusive(scope, (file, helper) => {
    const work = reconcile(file, scope, helper, changes, proof, peer);
    if (peer) return drive(work);
    work.next();
  });
}

function matchesParticipant(
  envelope: object,
  version: number,
  recorded: string | null | undefined,
  id: string | undefined,
) {
  if (recorded !== undefined && recorded !== (id ?? null)) return false;
  if (version === 2 && 'participantDigest' in envelope) {
    if (typeof id !== 'string' || typeof envelope.participantDigest !== 'string') return false;
    if (envelope.participantDigest.startsWith('json-sha256:'))
      return envelope.participantDigest === participantDigest(id);
    // The prerelease hashed raw UTF-8. Its encoding cannot distinguish U+FFFD
    // from an unpaired surrogate, so such a digest cannot prove identity.
    return !Buffer.from(id).toString().includes('\uFFFD') && envelope.participantDigest === sha256(id);
  }
  return (
    ('participant' in envelope ? envelope.participant : version === 2 ? (recorded ?? undefined) : undefined) ===
    id
  );
}

function* recover(
  file: string,
  scope: OperationScope,
  helper: StagingRuntime,
  moved?: { from: string; to: string },
  peer?: WorkspaceParticipant,
): Generator<Promise<void>, void> {
  const raw = snapshot(file);
  if (raw === null) throw new Error('Missing operation journal');
  let envelope: unknown;
  try {
    envelope = JSON.parse(raw);
  } catch {
    throw new Error('Invalid operation journal');
  }
  if (!envelope || typeof envelope !== 'object' || !('reference' in envelope) || !('journal' in envelope))
    throw new Error('Recovery scope mismatch');
  let reference = checkReference(scope, file, envelope.reference);
  const recorded = JSON.parse(reference) as { id: string; participant?: string | null; rootId?: string };
  if (recorded.rootId !== undefined && recorded.rootId !== workspaceId(scope))
    throw new Error('Protected workspace changed');
  let original = parseHookJournal(JSON.stringify(envelope.journal), scope.targets);
  const participant = peer?.id;
  if (!matchesParticipant(envelope, original.version, recorded.participant, participant))
    throw new Error('Recovery requires the original transaction participant');
  const move = (candidate: string) =>
    moved && candidate.startsWith(moved.from + path.sep)
      ? path.join(moved.to, path.relative(moved.from, candidate))
      : candidate;
  const additionalPointers = scope.pointers.map(move).filter((p) => !scope.pointers.includes(p));
  const terminal = original.phase === 'committed' || original.phase === 'aborted';
  const boundReference = JSON.stringify({ ...recorded, rootId: original.rootId ?? workspaceId(scope) });
  const matchesPointer = (raw: string | null) =>
    raw === reference || (!recorded.rootId && raw === boundReference);
  if (
    moved &&
    (!additionalPointers.length ||
      !additionalPointers.every((p) => matchesPointer(snapshot(p)) || (terminal && snapshot(p) === null)))
  )
    throw new Error('Moved operation pointer does not match');
  assertRoot(scope, original);
  const pointers = [...scope.pointers, ...additionalPointers];
  if (
    pointers.some((p) => {
      const v = snapshot(p);
      return v !== null && !matchesPointer(v);
    })
  )
    throw new Error('Unrecognized operation pointer');
  const relocated = original.targets.map((row) => ({ ...row, file: move(row.file) }));
  if (new Set(relocated.map((row) => row.file)).size !== relocated.length)
    throw new Error('Overlapping recovery targets');
  if (original.version === 1 && !terminal) {
    const rollback = original.phase === 'pending';
    const rootId: string = JSON.parse(boundReference).rootId;
    assertRoot(scope, { version: 2, rootId });
    const targets = upgradeLegacyTargets(relocated, rollback, {
      helper,
      directory: scope.root ?? path.dirname(scope.directory),
      id: rootId,
    });
    original = {
      version: 2,
      rootId,
      phase: 'reconciling',
      ...(rollback && { recoveryDecision: 'rollback' }),
      targets: targets.map((row, i) => ({ ...row, file: scope.targets[i] })),
    };
    assertRoot(scope, original);
    for (const p of pointers) if (snapshot(p) === reference) writeAtomic(p, boundReference, { mode: 0o600 });
    reference = boundReference;
    writeJournal(file, reference, participant, original);
  }
  const journal = { ...original, targets: original.targets.map((row) => ({ ...row, file: move(row.file) })) };
  const save = (phase: typeof journal.phase) => {
    assertRoot(scope, journal);
    writeJournal(file, reference, participant, { ...original, phase });
  };
  const anchor = {
    helper,
    directory: scope.root ?? path.dirname(scope.directory),
    id: journal.rootId ?? workspaceId(scope),
  };
  let decision: 'commit' | 'rollback' = journal.phase === 'committed' ? 'commit' : 'rollback';
  checkJournalTemporaries(journal, terminal);
  if (terminal) checkSnapshots(journal.targets, journal.phase === 'committed' ? 'after' : 'before', true);
  else if (journal.phase !== 'staging') {
    if (journal.phase === 'pending') rollbackTargets(journal, () => save('pending'), anchor);
    else {
      finishReconciliation(journal, () => save('reconciling'), anchor);
      decision = 'commit';
    }
    save(decision === 'commit' ? 'committed' : 'aborted');
  }
  assertRoot(scope, journal);
  if (peer) yield peer.finish(recorded.id, journal.recoveryDecision ?? decision);
  assertRoot(scope, journal);
  cleanJournalTemporaries(journal);
  clear(file, reference, [...scope.pointers, ...additionalPointers]);
}

export function recoverHookOperation(scope: OperationScope, moved?: { from: string; to: string }) {
  exclusive(scope, (file, helper) => recover(file, scope, helper, moved).next());
}

export function recoverWithParticipant(scope: OperationScope, peer: WorkspaceParticipant) {
  return exclusive(scope, (file, helper) => drive(recover(file, scope, helper, undefined, peer)));
}
