import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { sha256 } from '../layout/fs.js';
import type { OutputMutations } from '../layout/writer.js';
import {
  rollbackExclusions,
  stageExclusions,
  verifyExclusions,
  type GitExcludeIntentV1,
} from './exclude-intent.js';
import {
  assertPostimages,
  atomicWrite,
  entry,
  ID,
  isHookStagingEntry,
  layoutReconciliationProof,
  location,
  pathParts,
  placeLink,
  readLog,
  rootIdentity,
  removeEmptyOutputParents,
  same,
  snapshot,
  statOf,
  STORAGE,
  targetFile,
  validateLayoutPath,
  validSkillTreeChange,
  writeImage,
  type Change,
  type Image,
  type Log,
} from './layout-journal.js';
export { layoutFileDigest, layoutReconciliationProof, removeEmptyOutputParents } from './layout-journal.js';

type SkillTreeOperation = { build(draft: string): void } | { validate(): void };

export type LayoutMutations = OutputMutations & {
  skillTree(destination: string, operation: SkillTreeOperation): void;
};

type StageLayout = (mutations: LayoutMutations) => void | Promise<void>;

export function layoutParticipant(
  rootInput: string,
  apply?: StageLayout,
  persist?: StageLayout,
  options: {
    hooks?: boolean;
    host?: boolean;
    exclude?: GitExcludeIntentV1;
    prepare?: (id: string) => void | Promise<void>;
  } = {},
) {
  const root = realpathSync(rootInput);
  const relative = (file: string) => {
    const resolved = path.resolve(file);
    let chosen = path.relative(path.resolve(rootInput), resolved);
    if (chosen.startsWith(`..${path.sep}`) || chosen === '..') {
      chosen = path.relative(root, resolved);
    }
    if (chosen.startsWith(`..${path.sep}`) || chosen === '..') {
      for (let cur = path.dirname(resolved); cur !== path.dirname(cur); cur = path.dirname(cur)) {
        try {
          if (realpathSync(cur) === root) {
            chosen = path.relative(cur, resolved);
            break;
          }
        } catch {
          /* ancestor may not exist yet */
        }
      }
    }
    return chosen.split(path.sep).join('/');
  };
  let staged: { id: string; mutations: LayoutMutations; ready: () => void; confirm: () => void } | undefined;
  return {
    id: 'pack-layout-v1',
    async stage(operationId: string) {
      const journal = location(root, operationId);
      const dir = path.dirname(journal);
      if (!apply || statOf(dir)) throw new Error('Cannot stage a layout twice');
      const removed = path.join(dir, '.pending-removal');
      const log: Log = {
        version: 1,
        root,
        rootId: rootIdentity(root),
        id: operationId,
        changes: [],
        hooks: !!options.hooks,
        host: !!options.host,
        exclude: options.exclude,
      };
      const observed: Pick<Change, 'rel' | 'after' | 'tree'>[] = [];
      const save = () => {
        if (rootIdentity(root) !== log.rootId || location(root, operationId) !== journal)
          throw Error('Layout root changed');
        atomicWrite(journal, JSON.stringify(log), 0o600, dir);
      };
      save();
      if (log.exclude) await stageExclusions(root, log.exclude, save);
      await options.prepare?.(operationId);
      const prepareParents = (rel: string) => {
        const parts = pathParts(rel);
        let parent = root;
        for (let index = 0; index < parts.length - 1; index++) {
          parent = path.join(parent, parts[index]);
          const existing = statOf(parent);
          if (existing?.isDirectory()) continue;
          if (existing) throw new Error(`Invalid layout parent: ${rel}`);
          const parentRel = parts.slice(0, index + 1).join('/');
          validateLayoutPath(parentRel, true);
          const draft = path.join(dir, '.pending-directory');
          mkdirSync(draft);
          const after = snapshot(draft);
          log.changes.push({ rel: parentRel, before: null, after });
          observed.push({ rel: parentRel, after });
          save();
          if (statOf(parent)) throw new Error(`Parent appeared while staging: ${parentRel}`);
          renameSync(draft, parent);
        }
      };
      const draftTree = path.join(dir, '.pending-skills');
      const change = (file: string, after: Image, bytes?: string | Uint8Array, skills?: SkillTreeOperation) => {
        const rel = relative(file);
        file = targetFile(root, rel);
        if (after !== null) prepareParents(rel);
        const before = snapshot(file);
        const row: Change = { rel, before, after };
        if (skills) {
          if (!validSkillTreeChange(row) || 'validate' in skills !== (after === null))
            throw new Error(`Skill directory changed: ${rel}`);
          if ('validate' in skills) skills.validate();
          row.tree = true;
        }
        observed.push(row);
        if (same(before, after)) return;
        if (before?.kind === 'file') row.bytes = readFileSync(file).toString('base64');
        if (before?.kind === 'directory') row.backup = `old-${log.changes.length}`;
        log.changes.push(row);
        save();
        if (!same(snapshot(file), before)) throw new Error(`Path changed while staging: ${rel}`);
        if (row.backup) renameSync(file, path.join(path.dirname(journal), row.backup));
        if (after?.kind === 'directory') renameSync(draftTree, file);
        else if (after?.kind === 'file') atomicWrite(file, bytes!, after.mode, dir);
        else if (after?.kind === 'link') placeLink(file, after.target, dir);
        else if (!row.backup) {
          // A removable file must be restorable by rename from this same journal directory.
          renameSync(file, removed);
          unlinkSync(removed);
        }
      };
      const mutations: LayoutMutations = {
        skillTree(destination, operation) {
          if ('validate' in operation) return change(destination, null, undefined, operation);
          mkdirSync(draftTree);
          operation.build(draftTree);
          change(destination, snapshot(draftTree), undefined, operation);
        },
        write(file, bytes, mode = null) {
          const actual = targetFile(root, relative(file));
          const previous = statOf(actual);
          if (previous && !previous.isFile()) throw new Error(`Cannot overwrite a non-file: ${file}`);
          const nextMode =
            process.platform === 'win32'
              ? 0o666
              : (mode ?? (previous ? previous.mode & 0o7777 : 0o666 & ~process.umask()));
          change(file, { kind: 'file', hash: sha256(bytes), mode: nextMode }, bytes);
        },
        remove(file) {
          change(file, null);
        },
        bind(destination, target) {
          change(destination, target !== null ? { kind: 'link', target: path.resolve(target) } : null);
        },
      };
      await apply(mutations);
      staged = {
        id: operationId,
        mutations,
        ready() {
          assertPostimages(root, observed);
          log.ready = true;
          save();
        },
        confirm() {
          if (!log.ready || log.hooks) throw Error('Expected a ready independent layout');
          assertPostimages(root, observed);
          log.committed = true;
          save();
        },
      };
    },
    async beforeCommit(operationId: string) {
      if (!staged || staged.id !== operationId) throw new Error('Layout was not prepared for confirmation');
      await persist?.(staged.mutations);
      if (options.exclude) await verifyExclusions(root, options.exclude);
      staged.ready();
    },
    confirm(operationId: string) {
      if (!staged || staged.id !== operationId) throw Error('Layout is not staged');
      staged.confirm();
    },
    async verifyReconciliation(operationId: string, proof: string) {
      if (layoutReconciliationProof(root, operationId) !== proof) throw new Error('Layout evidence changed');
    },
    async finish(operationId: string, decision: 'commit' | 'rollback') {
      const journal = location(root, operationId);
      const dir = path.dirname(journal);
      const draftTree = path.join(dir, '.pending-skills');
      const discard = (file: string) => {
        renameSync(file, draftTree);
        rmSync(draftTree, { recursive: true });
      };
      const pending = path.join(dir, '.pending');
      if (statOf(pending)) unlinkSync(pending);
      const removed = path.join(dir, '.pending-removal');
      if (statOf(removed)) unlinkSync(removed);
      const draft = path.join(dir, '.pending-directory');
      if (statOf(draft)) rmdirSync(draft);
      if (!statOf(journal)) {
        if (statOf(dir)) rmdirSync(dir);
        return;
      }
      const log = readLog(root, operationId, journal);
      if (decision === 'commit' && (!log.ready || log.undo !== undefined))
        throw Error('Layout is not ready for confirmation');
      if (decision === 'rollback' && log.committed) throw Error('Layout already committed');
      if (statOf(draftTree)) rmSync(draftTree, { recursive: true });
      if (decision === 'rollback') {
        for (let index = (log.undo ?? log.changes.length) - 1; index >= 0; index--) {
          const row = log.changes[index];
          const file = targetFile(
            root,
            row.rel,
            row.after?.kind === 'directory' || row.before?.kind === 'directory',
          );
          const current = snapshot(file);
          const backup = row.backup && path.join(dir, row.backup);
          const saved = backup ? snapshot(backup) : null;
          if (!same(current, row.before) || saved) {
            const hasOnlyHookStaging =
              !row.tree &&
              row.before === null &&
              row.after?.kind === 'directory' &&
              current?.kind === 'directory' &&
              same({ ...current, hash: row.after.hash }, row.after) &&
              readdirSync(file).every((name) => isHookStagingEntry(row.rel, name, path.join(file, name)));
            if (
              !hasOnlyHookStaging &&
              ((!same(current, row.after) && !(saved && current === null)) ||
                (backup && !same(saved, row.before)))
            ) {
              throw new Error(`Layout changed after interruption; unexpected path preserved: ${row.rel}`);
            }
            if (backup) {
              if (current) unlinkSync(file);
              renameSync(backup, file);
            } else if (row.tree) {
              discard(file);
            } else if (!hasOnlyHookStaging || !readdirSync(file).length) writeImage(file, row, dir);
          }
          log.undo = index;
          atomicWrite(journal, JSON.stringify(log), 0o600, dir);
        }
        if (log.exclude) await rollbackExclusions(root, log.exclude);
      } else {
        if (log.exclude) await verifyExclusions(root, log.exclude);
        assertPostimages(root, log.changes);
        for (const { rel, after } of log.changes)
          if (after === null) {
            removeEmptyOutputParents(root, path.dirname(path.join(root, rel)));
          }
        for (const row of log.changes)
          if (row.backup && statOf(path.join(dir, row.backup))) {
            if (!same(snapshot(path.join(dir, row.backup)), row.before))
              throw new Error(`Backup directory changed: ${row.rel}`);
            const backup = path.join(dir, row.backup);
            if (row.tree) {
              discard(backup);
              continue;
            }
            if (!readdirSync(backup).length) {
              rmdirSync(backup);
              continue;
            }
            // Legacy trees are retained; deleting a validated old checkout is not needed to commit an alias.
            const retained = path.join(path.dirname(dir), `${operationId}-${row.backup}`);
            if (statOf(retained)) throw new Error(`Backup path occupied: ${row.rel}`);
            renameSync(path.join(dir, row.backup), retained);
          }
      }
      unlinkSync(journal);
      rmdirSync(dir);
    },
  };
}

export interface PendingLayoutTransaction {
  operationId: string;
  ready: boolean;
}

export function findPendingLayoutTransactions(rootInput: string): PendingLayoutTransaction[] {
  const root = realpathSync(rootInput);
  const storageDir = entry(root, STORAGE.split(path.sep).join('/'));
  const storageStat = lstatSync(storageDir, { throwIfNoEntry: false });
  if (!storageStat) return [];
  if (!storageStat.isDirectory() || storageStat.isSymbolicLink()) {
    throw new Error('Invalid transaction directory');
  }
  const pending: PendingLayoutTransaction[] = [];
  for (const dirEntry of readdirSync(storageDir, { withFileTypes: true })) {
    if (!ID.test(dirEntry.name)) continue;
    const txDir = path.join(storageDir, dirEntry.name);
    const txStat = lstatSync(txDir, { throwIfNoEntry: false });
    if (!txStat?.isDirectory() || txStat.isSymbolicLink()) {
      throw new Error('Invalid transaction record');
    }
    const journal = location(root, dirEntry.name);
    if (!statOf(journal)) continue;
    const log = readLog(root, dirEntry.name, journal);
    pending.push({ operationId: dirEntry.name, ready: Boolean(log.ready) });
  }
  return pending;
}

export async function recoverLayoutTransaction(
  rootInput: string,
  operationId: string,
  decision: 'commit' | 'rollback',
): Promise<void> {
  const root = realpathSync(rootInput);
  const journal = location(root, operationId);
  const dir = path.dirname(journal);
  await layoutParticipant(root).finish(operationId, decision);
  removeEmptyOutputParents(root, path.dirname(dir));
}
