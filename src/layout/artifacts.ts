import { existsSync, lstatSync, readdirSync, realpathSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  conflict,
  inspect,
  locateStore,
  planArtifact,
  storePath,
  validateOld,
  type PublishedArtifact,
  type Store,
} from './artifact-inspection.js';
import { checkPublication, publish, rejectPublication } from './artifact-publication.js';
import { isInnerRelPath, sha256, switchDirectoryBinding, toPosix } from './fs.js';
import { applications, type LayoutPlan } from './engine.js';
import { rulesDir } from './registry.js';
import type { Artifacts, OutputMutations, Ownership, Staged } from './writer.js';

export type LayoutArtifactEntry = Pick<Staged, 'rel' | 'newHash'> & {
  buf: Staged['buf'] | string;
  mode?: Staged['mode'];
};

export interface LayoutArtifactIdentity {
  readonly digest: string;
  readonly target: string;
}

export type VerificationConflict = {
  status: 'conflict';
  code:
    | 'address-mismatch'
    | 'outside-store'
    | 'broken-link'
    | 'not-directory'
    | 'modified-artifact'
    | 'foreign-artifact-files'
    | 'unreadable'
    | 'unverifiable-identity';
};

export type LayoutArtifactVerification =
  | { status: 'verified'; identity: LayoutArtifactIdentity; assertCurrent(): void }
  | { status: 'missing'; identity: LayoutArtifactIdentity; assertCurrent(): void }
  | {
      status: 'incomplete';
      identity: LayoutArtifactIdentity;
      missing: readonly string[];
      assertCurrent(): void;
    }
  | VerificationConflict;

export type LayoutArtifactRejection =
  | 'broken-link'
  | 'outside-store'
  | 'not-directory'
  | 'foreign-files'
  | 'modified-artifact'
  | 'foreign-artifact-files';

export interface LayoutArtifactStoreIdentity {
  readonly path: string;
  readonly dev: string;
  readonly ino: string;
}

export interface LayoutArtifactStore {
  root: string;
  artifacts: string;
  renderer: unknown;
  nestedLinks?: ReadonlySet<string>;
  trustedArtifacts: LayoutArtifactStoreIdentity;
  reject?: (reason: LayoutArtifactRejection, location: string, files?: string[]) => never;
}

export interface ArtifactLayout extends Artifacts {
  prepare(group: string, entries: readonly LayoutArtifactEntry[]): string | null;
  identify(group: string, entries: readonly LayoutArtifactEntry[]): LayoutArtifactIdentity | null;
  verifyPublished(
    group: string,
    entries: readonly LayoutArtifactEntry[],
    target: string,
  ): LayoutArtifactVerification;
}

/** Prepare immutable resource snapshots. Mutable MCP and hook documents stay in the checkout. */
export function prepareLayoutArtifacts(plan: LayoutPlan<string>, store: LayoutArtifactStore) {
  const application = applications.get(plan);
  if (!application) throw TypeError('Expected a layout plan');
  application.checkSources();
  const { adapter } = application;
  const groups = [adapter.skillsDir, adapter.agentsDir, rulesDir(adapter.target)];
  const snapshots = artifactLayout(groups, store);
  const entries = application.entries
    .filter((file) => snapshots.group(file.path))
    .map((file) => ({
      rel: file.path,
      buf: Buffer.from(file.content),
      newHash: sha256(file.content),
      mode: file.executable ? 0o111 : 0,
    }));
  return groups.flatMap((group) => {
    const target = snapshots.prepare(group, entries);
    if (!target) return [];
    const result = snapshots.verifyPublished(group, entries, target);
    if (result.status !== 'verified') throw Error(`Unverified resource snapshot: ${group}`);
    return [{ group, ...result.identity, assertCurrent: result.assertCurrent }];
  });
}

export function artifactLayout(groups: readonly string[], store: LayoutArtifactStore): ArtifactLayout {
  if (groups.some((group) => !isInnerRelPath(group))) throw new TypeError('Expected relative artifact groups');
  const group = (rel: string) => artifactGroup(groups, rel);
  const reject =
    store.reject ??
    ((reason, location, files) => {
      throw new Error(`${location}: ${reason}${files?.length ? ` (${files.join(', ')})` : ''}`);
    });
  const trusted = store.trustedArtifacts;
  if (
    !trusted ||
    typeof trusted.path !== 'string' ||
    !path.isAbsolute(trusted.path) ||
    path.resolve(trusted.path) !== trusted.path ||
    trusted.path.includes('\0') ||
    typeof trusted.dev !== 'string' ||
    !/^(?:0|[1-9]\d*)$/.test(trusted.dev) ||
    typeof trusted.ino !== 'string' ||
    !/^(?:0|[1-9]\d*)$/.test(trusted.ino)
  )
    throw new TypeError('Expected previously confirmed physical artifact directory identity');
  const options = { ...store, trustedArtifacts: { ...trusted }, reject };
  const plan = (name: string, entries: readonly LayoutArtifactEntry[]) => {
    if (!groups.includes(name)) throw new TypeError(`Unknown artifact group: ${name}`);
    return planArtifact(name, entries, group, options);
  };
  return {
    group,
    identify: (name, entries) => plan(name, entries)?.identity ?? null,
    verifyPublished(name, entries, target) {
      let artifact;
      try {
        artifact = plan(name, entries);
      } catch (error) {
        if (error instanceof TypeError) return conflict('unverifiable-identity');
        throw error;
      }
      if (!artifact) return conflict('unverifiable-identity');
      if (
        typeof target !== 'string' ||
        !target ||
        target.includes('\0') ||
        (target !== artifact.identity.target && target.split(/[\\/]/).includes('..'))
      )
        return conflict('address-mismatch');
      const absolute = path.resolve(target);
      const paths = storePath(options);
      const before = inspect(artifact, absolute, paths);
      if (before.status === 'conflict') return before;
      const identity = artifact.identity;
      const assertCurrent = () => {
        if (!isDeepStrictEqual(inspect(artifact, absolute, paths), before))
          throw new Error(`${identity.target}: published artifact changed`);
      };
      return before.status === 'incomplete'
        ? { status: before.status, identity, missing: Object.freeze([...before.missing]), assertCurrent }
        : { status: before.status, identity, assertCurrent };
    },
    prepare(name, entries) {
      const artifact = plan(name, entries);
      return artifact ? publish(artifact, options, storePath(options)).target : null;
    },
    commit: (root, staged, old, mutations) =>
      commitLayout(root, staged, old, groups, group, options, mutations),
  };
}

export const artifactGroup = (groups: readonly string[], rel: string) =>
  groups.find((prefix) => rel.startsWith(`${prefix}/`)) ?? null;

function commitLayout(
  root: string,
  staged: Staged[],
  old: Ownership,
  candidates: readonly string[],
  sharedGroup: Artifacts['group'],
  store: Store,
  mutations?: OutputMutations,
) {
  const checkout = path.resolve(root);
  const groups = candidates.filter(
    (group) =>
      staged.some((entry) => sharedGroup(entry.rel) === group) ||
      Object.keys(old.files).some((rel) => sharedGroup(rel) === group),
  );
  const paths = storePath(store);
  if (groups.length) {
    const scope = locateStore(paths);
    if ('status' in scope) return rejectPublication(store, scope, store.artifacts);
  }
  const plan = groups.map((group) => ({
    group,
    old: validateOld(checkout, group, old, store),
    artifact: planArtifact(group, staged, sharedGroup, store),
    published: null as PublishedArtifact | null,
  }));
  for (const { artifact } of plan) if (artifact) checkPublication(artifact, store, paths);
  for (const item of plan) if (item.artifact) item.published = publish(item.artifact, store, paths);
  const switched: { destination: string; binding: ReturnType<typeof switchDirectoryBinding> }[] = [];
  try {
    for (const item of plan) {
      const destination = path.join(checkout, item.group);
      const target = item.published?.absoluteTarget ?? null;
      const unchanged =
        target &&
        item.old &&
        lstatSync(destination).isSymbolicLink() &&
        realpathSync(destination) === realpathSync(target);
      item.published?.assertCurrent();
      if (unchanged) continue;
      if (mutations) mutations.bind(destination, target);
      else
        switched.push({
          destination,
          binding: switchDirectoryBinding(destination, target, { hadOld: item.old }),
        });
    }
  } catch (error) {
    for (const { binding } of switched.reverse()) binding.rollback();
    throw error;
  }
  return {
    links: plan.map((item) => ({ rel: toPosix(item.group), target: item.published?.target ?? null })),
    finalize() {
      for (const { binding } of switched) binding.finalize();
      for (const item of switched) {
        let dir = path.dirname(item.destination);
        while (
          dir !== checkout &&
          path.relative(checkout, dir) &&
          existsSync(dir) &&
          !readdirSync(dir).length
        ) {
          rmdirSync(dir);
          dir = path.dirname(dir);
        }
      }
    },
    rollback() {
      for (const { binding } of [...switched].reverse()) binding.rollback();
    },
  };
}
