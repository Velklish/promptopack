import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { type LayoutTarget } from './adapter.js';
import {
  applications,
  type Application,
  type LayoutApplyOptions,
  type LayoutChangeSet,
  type LayoutPlan,
  type LayoutResult,
  type LayoutState,
} from './engine.js';
import { sha256 } from './fs.js';
import { planAgentResets, planMcp } from './mcp-changes.js';
import { serverHash } from './mcp.js';
import { assertRelativeOutput, destination, ownsMcpKeys, readLayoutState } from './ownership.js';
import { isBuiltInLayoutTarget, legacyAgentResetEntry, legacyAgentResetTarget, rulesDir } from './registry.js';
import { fields } from './stdio.js';
import { Writer } from './writer.js';

export async function applyLayout<T extends string = LayoutTarget>(
  plan: LayoutPlan<T>,
  previous: LayoutState<NoInfer<T>> = { files: {} },
  options?: LayoutApplyOptions<NoInfer<T>>,
): Promise<LayoutResult<T>> {
  // The private entry was stored with this plan and the same target type.
  const application = applications.get(plan) as Application<T> | undefined;
  if (!application) throw new Error('Expected a plan returned by planLayout');
  const settings =
    options === undefined ? {} : fields(options, 'layout apply options', ['stage', 'publishOwnership']);
  const { stage: requestedStage, publishOwnership } = settings;
  if (requestedStage !== undefined && typeof requestedStage !== 'function')
    throw new TypeError('Expected a layout stage callback');
  if (publishOwnership !== undefined && typeof publishOwnership !== 'function')
    throw new TypeError('Expected an ownership publisher');
  if (requestedStage && publishOwnership) throw new TypeError('Choose layout staging or ownership publication');
  const { registry, root, entries, mcp, mcpKeyAddress, adapter, scope, rulesMode, policy, resets } =
    application;
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(`Expected a regular workspace root: ${root}`);
  application.checkSources();
  const state = readLayoutState(previous, registry);
  if (state.target !== undefined && state.target !== adapter.target)
    throw new Error(`Ownership belongs to ${state.target}`);
  if (state.agentResets && !adapter.agentResets)
    throw new Error('Invalid target for inherited agent reset state');
  const legacyResets = adapter.target === legacyAgentResetTarget;
  if (state.agentResets?.length && !legacyResets) {
    if (!state.agentResetAddress) throw new TypeError('Unproven agent reset address in ownership state');
    if (!state.agentResetHashes) throw new TypeError('Unproven agent reset values in ownership state');
  }
  const checkMcpAddress = scope !== 'resources' && !isBuiltInLayoutTarget(adapter.target);
  for (const rel of Object.keys(state.serverKeys ?? {})) {
    if (!ownsMcpKeys(adapter, rel)) throw new TypeError(`Invalid MCP state path: ${rel}`);
    if (!checkMcpAddress) continue;
    if (!mcpKeyAddress) throw new TypeError(`Invalid MCP state path: ${rel}`);
    const saved = state.mcpKeyAddresses?.[rel];
    if (!saved) throw new TypeError(`Unproven MCP key address in ownership state: ${rel}`);
    if (saved.section !== mcpKeyAddress.section || saved.key !== mcpKeyAddress.key)
      throw new TypeError(`MCP key address does not match the layout plan: ${rel}`);
  }
  const ownDirectories = [adapter.skillsDir, adapter.agentsDir, rulesDir(adapter.target)];
  for (const rel of Object.keys(state.files)) {
    if (rel !== adapter.configPath && !ownDirectories.some((dir) => rel.startsWith(dir + '/')))
      throw new Error(`Invalid ownership path: ${rel}`);
    assertRelativeOutput(rel);
  }
  const touchedFiles = Object.fromEntries(
    Object.entries(state.files).filter(([rel]) => {
      if (scope === 'mcp') return rel === adapter.configPath;
      if (scope === 'resources' && rel === adapter.configPath) return false;
      return rulesMode !== 'select' || !rel.startsWith(`${rulesDir(adapter.target)}/`);
    }),
  );
  const retainedFiles = Object.fromEntries(
    Object.entries(state.files).filter(([rel]) => !Object.hasOwn(touchedFiles, rel)),
  );
  if (mcp) delete touchedFiles[mcp.path];
  const diagnostics = structuredClone(application.diagnostics);
  const writer = new Writer(root, { files: touchedFiles });
  const watched = new Map<string, string | null>();
  const snapshot = (rel: string) => {
    const file = destination(root, rel);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile()) throw new Error(`Output conflict: ${rel}`);
    if (rel === resets?.path && stat.nlink !== 1) throw new Error(`Refusing hard-linked output: ${rel}`);
    const bytes = readFileSync(file);
    return { bytes, fingerprint: `${stat.mode}:${stat.nlink}:${sha256(bytes)}` };
  };
  const watch = (rel: string) => {
    if (!watched.has(rel)) watched.set(rel, snapshot(rel)?.fingerprint ?? null);
  };
  const assertCurrent = () => {
    if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory())
      throw new Error(`Expected a regular workspace root: ${root}`);
    application.checkSources();
    for (const [rel, before] of watched)
      if ((snapshot(rel)?.fingerprint ?? null) !== before) throw new Error(`Stale output: ${rel}`);
  };
  for (const rel of Object.keys(touchedFiles)) watch(rel);
  for (const file of entries) {
    const abs = destination(root, file.path);
    if (file.path === mcp?.path) continue;
    watch(file.path);
    const stat = lstatSync(abs, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || !Object.hasOwn(state.files, file.path)))
      throw new Error(`Output conflict: ${file.path}`);
    if (stat && stat.nlink > 1 && file.path !== adapter.configPath)
      throw new Error(`Refusing hard-linked output: ${file.path}`);
    writer.stage(file.path, file.content, {
      mode: file.executable === undefined ? null : file.executable ? 0o111 : 0,
    });
  }
  let serverKeys = { ...state.serverKeys };
  const extra: string[] = [];
  const erased: string[] = [];
  const created = new Set(state.createdMcp);
  const securePaths = new Set([adapter.configPath]);
  for (const rel of scope === 'resources'
    ? []
    : new Set([...Object.keys(serverKeys), ...(mcp ? [mcp.path] : [])])) {
    if (!mcp || mcp.path !== rel) throw new Error(`Invalid MCP state path: ${rel}`);
    watch(rel);
    const commit = planMcp(
      root,
      mcp,
      serverKeys[rel] ?? {},
      created.has(rel),
      policy,
      adapter.target,
      diagnostics,
    );
    if (!commit) {
      delete serverKeys[rel];
      created.delete(rel);
      continue;
    }
    if (commit.created) created.add(rel);
    if (Object.keys(commit.hashes).length) serverKeys = { ...serverKeys, [rel]: commit.hashes };
    else {
      delete serverKeys[rel];
      created.delete(rel);
    }
    extra.push(rel);
    if (commit.remove) erased.push(rel);
    else if (commit.changed) {
      writer.stage(rel, commit.content, { adopt: true });
      writer.released.add(rel);
    }
  }
  let nextResets = state.agentResets;
  let nextResetHashes = state.agentResetHashes;
  if (resets && (policy.resetInheritedAgents || state.agentResets?.length)) {
    const before = snapshot(resets.path);
    watched.set(resets.path, before?.fingerprint ?? null);
    const previousHashes = legacyResets
      ? Object.fromEntries((state.agentResets ?? []).map((name) => [name, serverHash(legacyAgentResetEntry)]))
      : (state.agentResetHashes ?? {});
    const reset = planAgentResets(
      before?.bytes.toString('utf8') ?? null,
      resets,
      previousHashes,
      adapter.target,
    );
    nextResets = Object.keys(reset.hashes);
    nextResetHashes = reset.hashes;
    if (reset.content !== undefined) {
      writer.stage(resets.path, reset.content, { adopt: true });
      writer.released.add(resets.path);
      extra.push(resets.path);
    }
  }
  const resetAddress = legacyResets ? undefined : adapter.agentResetAddress;
  const nextMcpAddresses =
    scope === 'resources'
      ? state.mcpKeyAddresses
      : mcp && mcpKeyAddress && Object.hasOwn(serverKeys, mcp.path)
        ? { [mcp.path]: { ...mcpKeyAddress } }
        : undefined;
  const nextState = (files: Record<string, string>): LayoutState<T> => ({
    target: adapter.target,
    files: { ...retainedFiles, ...files },
    serverKeys,
    createdMcp: [...created],
    ...(nextMcpAddresses && { mcpKeyAddresses: structuredClone(nextMcpAddresses) }),
    ...(nextResets && {
      agentResets: nextResets,
      ...(resetAddress && { agentResetAddress: { ...resetAddress }, agentResetHashes: { ...nextResetHashes } }),
    }),
  });
  if (requestedStage) {
    writer.preflight();
    const finalFiles = Object.fromEntries(
      writer.staged.filter((file) => !writer.released.has(file.rel)).map((file) => [file.rel, file.newHash]),
    );
    const changed = writer.staged.filter(
      (file) =>
        file.diskHash !== file.newHash ||
        (process.platform !== 'win32' &&
          file.mode !== null &&
          (lstatSync(file.abs).mode & 0o111) !== file.mode),
    );
    const removes = [
      ...Object.keys(touchedFiles).filter(
        (rel) => !Object.hasOwn(finalFiles, rel) && !writer.released.has(rel) && watched.get(rel) !== null,
      ),
      ...erased,
    ];
    const writes = changed.map((file) => ({
      path: file.rel,
      content: Buffer.from(file.buf),
      secure: securePaths.has(file.rel),
      ...(file.mode !== null && { executable: !!file.mode }),
    }));
    const stagedState = nextState(finalFiles);
    await requestedStage({
      writes,
      removes: [...removes],
      state: structuredClone(stagedState),
      diagnostics: structuredClone(diagnostics),
      assertCurrent,
    } satisfies LayoutChangeSet<T>);
    return {
      state: stagedState,
      written: changed.filter((file) => file.diskHash === null).map((file) => file.rel),
      updated: changed.filter((file) => file.diskHash !== null).map((file) => file.rel),
      removed: removes,
      diagnostics,
    };
  }
  const atomic = { paths: securePaths, restoreOriginalMode: true };
  const removed = await writer.transaction(
    extra,
    async () => {
      const removed = writer.apply(assertCurrent, atomic);
      for (const rel of erased) writer.removeOutput(path.join(root, rel));
      if (publishOwnership) await publishOwnership(nextState(writer.files));
      return [...removed, ...erased];
    },
    {
      atomic,
      checkRollbackPath: publishOwnership
        ? (rel) => {
            destination(root, rel);
          }
        : undefined,
    },
  );
  return {
    state: nextState(writer.files),
    written: writer.written,
    updated: writer.updated,
    removed,
    diagnostics,
  };
}
