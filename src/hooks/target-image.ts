import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { sha256 } from '../layout/fs.js';
import { type StagingProof, type StagingRequest } from './protected-rename.js';

type Identity = string | null;

interface Publication {
  directory: string;
  directoryId: string;
  from: Identity;
  fromHash: string | null;
}

export interface PhysicalImages {
  forward?: Publication;
  undo?: Publication;
  before: Identity;
  after?: Identity;
  restored?: Identity;
  observed: Identity[];
  ancestor: { up: number; id: string };
}

export function fileIdentity(file: string): Identity {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : null;
}

export function ancestor(file: string) {
  let directory = path.dirname(file);
  let up = 0;
  let id;
  while ((id = fileIdentity(directory)) === null) {
    directory = path.dirname(directory);
    up++;
  }
  return { up, id };
}

export interface TargetChange {
  readonly file: string;
  readonly before: string | null;
  readonly after: string | null;
  readonly observed?: readonly (string | null)[];
  readonly physical?: PhysicalImages;
}

type Image = string | null | { sha256: string };

export interface JournalTarget extends Omit<TargetChange, 'before' | 'after' | 'observed'> {
  readonly before: Image;
  readonly after: Image;
  readonly observed?: readonly Image[];
}

export const digest = (value: string | null) => (value === null ? null : { sha256: sha256(value) });

const hash = (value: Image) => (typeof value === 'string' ? sha256(value) : (value?.sha256 ?? null));

export const same = (left: Image, right: Image) =>
  left === right ||
  (((typeof left === 'object' && left !== null) || (typeof right === 'object' && right !== null)) &&
    hash(left) === hash(right));

export interface Journal {
  readonly version: 1 | 2;
  readonly rootId?: string;
  readonly recoveryDecision?: 'rollback';
  readonly phase: 'staging' | 'pending' | 'committed' | 'aborted' | 'reconciling';
  readonly targets: readonly JournalTarget[];
}

export const journalLimit = 4 * 1024 * 1024;

const text = (v: unknown): v is string | null =>
  v === null ||
  (typeof v === 'string' && Buffer.byteLength(v) <= journalLimit && Buffer.from(v).toString() === v);

export const invalid = (): never => {
  throw new Error('Invalid protected operation');
};

export class UnsafeHookPathError extends Error {
  constructor(message = 'Invalid protected operation') {
    super(message);
  }
}

function safePath(file: string) {
  if (!path.isAbsolute(file) || path.normalize(file) !== file || path.basename(file) === '')
    throw new UnsafeHookPathError();
  let parent = path.dirname(file);
  while (!lstatSync(parent, { throwIfNoEntry: false })) parent = path.dirname(parent);
  if (realpathSync(parent) !== parent) throw new UnsafeHookPathError();
}

export function snapshot(file: string): string | null {
  safePath(file);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new UnsafeHookPathError();
  if (stat.size > journalLimit) return invalid();
  const bytes = readFileSync(file);
  const value = bytes.toString();
  if (!Buffer.from(value).equals(bytes)) return invalid();
  return value;
}

function physicalImages(
  value: unknown,
  before: Image,
  after: Image,
  observed: readonly Image[],
): PhysicalImages {
  const id = (v: unknown): v is string => typeof v === 'string' && /^\d+:\d+:-?\d+$/.test(v);
  const matches = (key: unknown, bytes: Image) => (bytes === null ? key === null : id(key));
  if (
    !value ||
    typeof value !== 'object' ||
    !('before' in value) ||
    !matches(value.before, before) ||
    ('after' in value && !matches(value.after, after)) ||
    ('restored' in value && !matches(value.restored, before)) ||
    !('observed' in value) ||
    !Array.isArray(value.observed) ||
    value.observed.length !== observed.length ||
    !value.observed.every((key, i) => matches(key, observed[i])) ||
    !('ancestor' in value)
  )
    return invalid();
  const p = value as PhysicalImages;
  const previous = [before, ...observed],
    previousIds = [p.before, ...p.observed];
  for (const [direction, record] of [
    ['after', 'forward'],
    ['restored', 'undo'],
  ] as const) {
    if (!Object.hasOwn(value, record)) {
      if (Object.hasOwn(value, direction)) return invalid();
      continue;
    }
    const proof = p[record];
    if (
      !Object.hasOwn(value, direction) ||
      !proof ||
      typeof proof !== 'object' ||
      typeof proof.directory !== 'string' ||
      !/^\.layout-[a-zA-Z0-9]{6}$/.test(proof.directory) ||
      !id(proof.directoryId) ||
      !(proof.from === null
        ? proof.fromHash === null
        : id(proof.from) && typeof proof.fromHash === 'string' && /^[0-9a-f]{64}$/.test(proof.fromHash))
    )
      return invalid();
    const matchesSource = (bytes: Image, key: Identity | undefined) =>
      proof.from === key && proof.fromHash === hash(bytes);
    if (
      record === 'forward'
        ? !matchesSource(previous.at(-1)!, previousIds.at(-1))
        : !matchesSource(after, p.after) && !observed.some((bytes, i) => matchesSource(bytes, p.observed[i]))
    )
      return invalid();
  }
  const a = value.ancestor;
  if (
    !a ||
    typeof a !== 'object' ||
    !('up' in a) ||
    typeof a.up !== 'number' ||
    !Number.isSafeInteger(a.up) ||
    a.up < 0 ||
    a.up > 4096 ||
    !('id' in a) ||
    !id(a.id)
  )
    return invalid();
  return value as PhysicalImages;
}

export function newHookJournal(
  changes: readonly TargetChange[],
  allowed: readonly string[],
  phase: Journal['phase'],
  rootId: string,
) {
  const targets = changes.map((row) => ({
    ...row,
    physical: { before: fileIdentity(row.file), ancestor: ancestor(row.file), observed: [] },
  }));
  return parseHookJournal(JSON.stringify({ version: 2, rootId, phase, targets }), allowed);
}

export function parseHookJournal(raw: string, allowed: readonly string[]): Journal {
  if (
    Buffer.byteLength(raw) > journalLimit ||
    allowed.length === 0 ||
    allowed.length > 32 ||
    new Set(allowed).size !== allowed.length
  )
    return invalid();
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return invalid();
  }
  if (
    !doc ||
    typeof doc !== 'object' ||
    !('version' in doc) ||
    (doc.version !== 1 && doc.version !== 2) ||
    !('phase' in doc) ||
    (!(doc.version === 2 && doc.phase === 'staging') &&
      doc.phase !== 'pending' &&
      doc.phase !== 'committed' &&
      doc.phase !== 'aborted' &&
      doc.phase !== 'reconciling') ||
    !('targets' in doc) ||
    !Array.isArray(doc.targets) ||
    doc.targets.length !== allowed.length
  )
    return invalid();
  const { version } = doc;
  const rootId = 'rootId' in doc ? doc.rootId : undefined;
  if (version === 2 && (typeof rootId !== 'string' || !/^\d+:\d+:-?\d+$/.test(rootId))) return invalid();
  const decision = 'recoveryDecision' in doc ? doc.recoveryDecision : undefined;
  if (
    decision !== undefined &&
    (version !== 2 || decision !== 'rollback' || !['reconciling', 'committed'].includes(doc.phase))
  )
    return invalid();
  const image = (v: unknown): v is Image =>
    text(v) ||
    (version === 2 &&
      !!v &&
      typeof v === 'object' &&
      'sha256' in v &&
      typeof v.sha256 === 'string' &&
      /^[a-f0-9]{64}$/.test(v.sha256) &&
      Object.keys(v).length === 1);
  const targets = doc.targets.map((row: unknown, i): JournalTarget => {
    if (
      !row ||
      typeof row !== 'object' ||
      !('file' in row) ||
      row.file !== allowed[i] ||
      !('before' in row) ||
      !image(row.before) ||
      !('after' in row) ||
      !image(row.after)
    )
      return invalid();
    safePath(allowed[i]);
    const observed = 'observed' in row ? row.observed : [];
    if (!Array.isArray(observed) || observed.length > 4 || !observed.every(image)) return invalid();
    const physical =
      version === 2
        ? physicalImages('physical' in row ? row.physical : null, row.before, row.after, observed)
        : undefined;
    return {
      ...(physical && { physical }),
      file: allowed[i],
      before: row.before,
      after: row.after,
      ...(observed.length ? { observed } : {}),
    };
  });
  return {
    version,
    phase: doc.phase,
    targets,
    ...(typeof rootId === 'string' && { rootId }),
    ...(decision && { recoveryDecision: decision }),
  };
}

export function currentImage(row: JournalTarget) {
  if (row.physical) {
    let directory = path.dirname(row.file);
    for (let i = 0; i < row.physical.ancestor.up; i++) directory = path.dirname(directory);
    if (fileIdentity(directory) !== row.physical.ancestor.id) throw new Error('Protected target changed');
  }
  return readHookImage(row.file);
}

export function readHookImage(file: string) {
  const id = fileIdentity(file),
    bytes = snapshot(file);
  if (fileIdentity(file) !== id) throw new Error('Protected target changed');
  return { bytes, id };
}

export function isImage(
  row: JournalTarget,
  current: ReturnType<typeof currentImage>,
  direction: 'before' | 'after',
  terminal = false,
) {
  if (!same(current.bytes, row[direction])) return false;
  const p = row.physical;
  if (!p) return true;
  if (direction === 'before') {
    if (p.undo) return current.id === p.restored && evidence(row, 'before', terminal)?.finished === true;
    return current.id === p.before;
  }
  if (p.after !== undefined)
    return current.id === p.after && evidence(row, 'after', terminal)?.finished === true;
  if (row.observed?.length)
    return same(current.bytes, row.observed.at(-1)!) && current.id === p.observed.at(-1);
  return same(row.before, row.after) && current.id === p.before;
}

export function checkSnapshots(
  targets: readonly JournalTarget[],
  direction: 'before' | 'after',
  terminal = false,
) {
  for (const row of targets) {
    if (!isImage(row, currentImage(row), direction, terminal)) throw new Error('Protected target changed');
  }
}

export function evidence(row: JournalTarget, direction: 'before' | 'after', terminal = false) {
  const p = row.physical;
  const proof = direction === 'after' ? p?.forward : p?.undo;
  if (!p || !proof) return undefined;
  const dir = path.join(path.dirname(row.file), proof.directory);
  const slot = path.join(dir, 'image');
  const dirId = fileIdentity(dir);
  if (terminal && dirId === null) return { slot, dir, finished: true, prepared: false };
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (
    dirId !== proof.directoryId ||
    !stat?.isDirectory() ||
    (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())) ||
    realpathSync(dir) !== dir
  )
    throw new Error('Protected publication directory changed');
  const image = readHookImage(slot);
  const displaced =
    image.id === proof.from && (image.bytes === null ? null : sha256(image.bytes)) === proof.fromHash;
  const prepared =
    image.id === (direction === 'after' ? p.after : p.restored) && same(image.bytes, row[direction]);
  if (!prepared && !displaced && !(terminal && image.id === null))
    throw new Error('Protected target has an unrecognized value in ' + slot);
  return { slot, dir, prepared, finished: displaced || (terminal && image.id === null) };
}

export function stagingRequest(row: JournalTarget, p: PhysicalImages, value: Image): StagingRequest {
  if (value !== null && typeof value !== 'string') return invalid();
  const parent = path.dirname(row.file);
  let directory = parent;
  for (let i = 0; i < p.ancestor.up; i++) directory = path.dirname(directory);
  const mode = (lstatSync(row.file, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777;
  return { parent, ancestor: { directory, id: p.ancestor.id }, value, mode };
}

export function recordImage(
  p: PhysicalImages,
  direction: 'before' | 'after',
  source: ReturnType<typeof readHookImage>,
  staged: StagingProof,
) {
  p.ancestor = { up: 0, id: staged.parentId };
  p[direction === 'after' ? 'after' : 'restored'] = staged.imageId;
  p[direction === 'after' ? 'forward' : 'undo'] = {
    directory: staged.directory,
    directoryId: staged.directoryId,
    from: source.id,
    fromHash: hash(source.bytes),
  };
}
