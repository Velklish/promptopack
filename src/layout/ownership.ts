import { lstatSync } from 'node:fs';
import path from 'node:path';
import { type LayoutAdapterDescriptor, type LayoutAdapterRegistry } from './adapter.js';
import { type LayoutMcpKeyAddress, type LayoutState } from './engine.js';
import { object } from './mcp.js';
import { segment, unique } from './plan-input.js';
import {
  isBuiltInLayoutTarget,
  isDocumentProperty,
  layoutAdapterRegistry,
  legacyAgentResetTarget,
  readAgentResetAddress,
  sameAgentResetAddress,
} from './registry.js';
import { fields, stringList } from './stdio.js';

export function assertRelativeOutput(rel: string) {
  if (
    path.posix.isAbsolute(rel) ||
    path.win32.isAbsolute(rel) ||
    rel.split('/').some((s) => !s || s === '.' || s === '..' || s.includes('\\'))
  ) {
    throw new Error(`Output escapes the root: ${rel}`);
  }
}

export function destination(root: string, rel: string) {
  assertRelativeOutput(rel);
  let file = root;
  for (const part of rel.split('/')) {
    file = path.join(file, part);
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`Refusing linked output: ${rel}`);
  }
  return file;
}

export function readHashes(value: unknown) {
  const record = fields(value, 'ownership hashes', object(value) ? Object.keys(value) : []);
  return Object.fromEntries(
    Object.entries(record).map(([name, hash]) => {
      if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))
        throw new TypeError(`Invalid ownership hash: ${name}`);
      return [name, hash];
    }),
  );
}

export function readMcpKeyAddress(value: unknown): LayoutMcpKeyAddress {
  const { section, key } = fields(value, 'MCP key address', ['section', 'key']);
  if (!isDocumentProperty(key) || (section !== undefined && !isDocumentProperty(section))) {
    throw new TypeError('Invalid MCP key address');
  }
  return { ...(section !== undefined && { section }), key };
}

export function readLayoutState(value: unknown): LayoutState;

export function readLayoutState<T extends string>(
  value: unknown,
  registry: LayoutAdapterRegistry<T>,
): LayoutState<T>;

export function readLayoutState(
  value: unknown,
  registry: LayoutAdapterRegistry<string> = layoutAdapterRegistry,
): LayoutState<string> {
  const {
    target,
    files,
    serverKeys,
    createdMcp,
    mcpKeyAddresses,
    agentResets,
    agentResetAddress,
    agentResetHashes,
  } = fields(value, 'ownership state', [
    'target',
    'files',
    'serverKeys',
    'createdMcp',
    'mcpKeyAddresses',
    'agentResets',
    'agentResetAddress',
    'agentResetHashes',
  ]);
  const adapter = typeof target === 'string' ? registry.get(target) : undefined;
  if (target !== undefined && !adapter) throw new TypeError('Invalid ownership target');
  const adapters = adapter ? [adapter] : registry.list();
  const ownedFiles = readHashes(files);
  const keyMap =
    serverKeys === undefined
      ? {}
      : fields(serverKeys, 'MCP ownership', object(serverKeys) ? Object.keys(serverKeys) : []);
  const ownedKeys = Object.fromEntries(
    Object.entries(keyMap).map(([rel, hashes]) => {
      if (!adapters.some((candidate) => ownsMcpKeys(candidate, rel)))
        throw new TypeError(`Invalid MCP state path: ${rel}`);
      return [rel, readHashes(hashes)];
    }),
  );
  const created =
    createdMcp === undefined ? [] : stringList(createdMcp, 'Expected an array of created MCP paths');
  for (const rel of created) {
    if (!Object.hasOwn(ownedKeys, rel)) throw new TypeError(`Untracked created MCP path: ${rel}`);
  }
  const ownedPaths = Object.keys(ownedKeys);
  const addresses =
    mcpKeyAddresses === undefined ? undefined : fields(mcpKeyAddresses, 'MCP key addresses', ownedPaths);
  if (
    addresses &&
    (!adapter?.mcpMerge ||
      isBuiltInLayoutTarget(adapter.target) ||
      Object.keys(addresses).length !== ownedPaths.length)
  ) {
    throw new TypeError('MCP key addresses require a local target and exactly its owned paths');
  }
  const ownedAddresses =
    addresses &&
    Object.fromEntries(Object.entries(addresses).map(([rel, address]) => [rel, readMcpKeyAddress(address)]));
  const resets =
    agentResets === undefined ? undefined : stringList(agentResets, 'Expected an array of agent reset names');
  if (resets) {
    if (adapter && !adapter.agentResets)
      throw new TypeError('Invalid ownership target for inherited agent resets');
    const seen = new Set<string>();
    for (const name of resets) unique(seen, segment(name, 'agent reset'), 'agent reset');
  }
  const resetAddress = agentResetAddress === undefined ? undefined : readAgentResetAddress(agentResetAddress);
  if (
    resetAddress &&
    (!resets || !adapter?.agentResetAddress || !sameAgentResetAddress(resetAddress, adapter.agentResetAddress))
  ) {
    throw new TypeError('Agent reset address does not match the ownership target');
  }
  const resetHashes = agentResetHashes === undefined ? undefined : readHashes(agentResetHashes);
  if (
    resetHashes &&
    (!resetAddress ||
      !resets ||
      adapter?.target === legacyAgentResetTarget ||
      Object.keys(resetHashes).length !== resets.length ||
      resets.some((name) => !Object.hasOwn(resetHashes, name)))
  ) {
    throw new TypeError('Invalid agent reset ownership hashes');
  }
  return {
    ...(adapter && { target: adapter.target }),
    files: ownedFiles,
    serverKeys: ownedKeys,
    createdMcp: created,
    ...(ownedAddresses && { mcpKeyAddresses: ownedAddresses }),
    ...(resets && { agentResets: resets }),
    ...(resetAddress && { agentResetAddress: resetAddress }),
    ...(resetHashes && { agentResetHashes: resetHashes }),
  };
}

export function ownsMcpKeys(adapter: LayoutAdapterDescriptor<string>, rel: string) {
  return adapter.mcpMerge && adapter.configPath === rel;
}
