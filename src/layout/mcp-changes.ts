import { lstatSync, readFileSync } from 'node:fs';
import {
  type LayoutAdapterRenderer,
  type LayoutAgentResetAddress,
  type McpDocument,
  type McpRendering,
} from './adapter.js';
import { LayoutMcpError, type LayoutDiagnostic, type LayoutMcpPolicy } from './mcp-policy.js';
import { mergeMcpServers, object, sameServerConfig, serverHash } from './mcp.js';
import { destination } from './ownership.js';
import { sameAgentResetAddress } from './registry.js';

function snapshotMcpDocument({ path, schema, section, key, servers }: McpDocument): McpDocument {
  if (!object(servers)) throw new TypeError('Expected a map of MCP or agent reset values');
  const names = Object.keys(servers);
  // Serialize under the document key so toJSON receives the same key as in the preview.
  const serialized = JSON.parse(JSON.stringify({ [key]: servers })) as Record<string, unknown>;
  const materialized = Object.hasOwn(serialized, key) ? serialized[key] : undefined;
  if (
    !object(materialized) ||
    Object.keys(materialized).length !== names.length ||
    names.some((name) => !Object.hasOwn(materialized, name))
  ) {
    throw new TypeError('Expected JSON to preserve all MCP or agent reset names');
  }
  return { path, schema, section, key, servers: materialized };
}

export function snapshotMcpRendering({ file, document, empty, legacyHashes }: McpRendering): McpRendering {
  const { path, content, executable } = file;
  return {
    file: {
      path,
      content: typeof content === 'string' ? content : Buffer.from(content),
      ...(executable !== undefined && { executable }),
    },
    document: document && snapshotMcpDocument(document),
    empty,
    legacyHashes: legacyHashes && { ...legacyHashes },
  };
}

export function hashEntries(entries: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, serverHash(entry)]));
}

export function planMcp<T extends string>(
  root: string,
  mcp: McpDocument,
  previous: Record<string, string>,
  created: boolean,
  policy: LayoutMcpPolicy,
  target: T,
  diagnostics: LayoutDiagnostic<T>[],
) {
  const file = destination(root, mcp.path);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  const previousNames = Object.keys(previous);
  const noWork =
    !Object.keys(mcp.servers).length && (!stat || !previousNames.length) && (stat || !policy.emitEmpty);
  if (noWork && (!stat || policy.compatibility !== 'report')) return null;
  const before = stat ? readFileSync(file, 'utf8') : null;
  const invalid = (reason: string) =>
    new LayoutMcpError(`${mcp.path}: ${reason}`, { code: 'invalid-document', target, path: mcp.path, reason });
  let doc: unknown;
  try {
    doc = before === null ? (mcp.schema ? { $schema: mcp.schema } : {}) : JSON.parse(before);
  } catch {
    throw policy.compatibility === 'report'
      ? invalid('invalid JSON')
      : new SyntaxError(`${mcp.path}: invalid JSON`);
  }
  if (!object(doc) || (mcp.section && doc[mcp.section] !== undefined && !object(doc[mcp.section])))
    throw invalid('expected an MCP document');
  const scope = mcp.section ? ((doc[mcp.section] as Record<string, unknown> | undefined) ?? {}) : doc;
  const key = mcp.key;
  const old = scope[key];
  if (old !== undefined && !object(old)) throw invalid('expected a server map');
  if (noWork) return null;
  for (const name of previousNames) {
    if (
      old &&
      Object.hasOwn(old, name) &&
      serverHash(old[name]) !== previous[name] &&
      !(
        policy.compatibility === 'report' &&
        Object.hasOwn(mcp.servers, name) &&
        sameServerConfig(old[name], mcp.servers[name])
      )
    ) {
      throw new LayoutMcpError(`Edited MCP server: ${name}`, {
        code: 'edited-server',
        server: name,
        target,
        path: mcp.path,
      });
    }
  }
  const merged = mergeMcpServers(scope, mcp.servers, previousNames, {
    key,
    adoptIdentical: policy.unowned === 'adopt-identical',
  });
  for (const server of merged.kept) {
    const diagnostic = { code: 'foreign-server', target, path: mcp.path, server } as const;
    if (!policy.unowned || policy.unowned === 'refuse')
      throw new LayoutMcpError(`MCP server conflict: ${server}`, diagnostic);
    diagnostics.push(diagnostic);
  }
  const next = mcp.section ? { ...doc, [mcp.section]: merged.document } : merged.document;
  const content = `${JSON.stringify(next, null, 2)}\n`;
  const emptyScope =
    Object.keys(merged.document).every((k) => k === key) && !Object.keys(merged.servers).length;
  const ownedRemoval =
    policy.removeEmpty === 'owned-keys' &&
    !mcp.section &&
    previousNames.some((name) => old && Object.hasOwn(old, name));
  const remove =
    !!stat &&
    policy.removeEmpty !== 'keep' &&
    (created || ownedRemoval) &&
    emptyScope &&
    (!mcp.section ||
      Object.keys(doc).every((k) => k === mcp.section || (k === '$schema' && doc[k] === mcp.schema)));
  return {
    hashes: Object.fromEntries(merged.owned.map((name) => [name, serverHash(merged.servers[name])])),
    changed: !sameServerConfig(next, doc),
    content,
    created: !stat,
    remove,
  };
}

export function renderAgentResets(
  renderer: LayoutAdapterRenderer,
  names: readonly string[],
  address: LayoutAgentResetAddress,
) {
  const document = renderer.agentResets?.(names);
  if (!document) throw new TypeError('Invalid inherited agent reset rendering');
  const snapshot = snapshotMcpDocument(document);
  if (
    !sameAgentResetAddress(snapshot, address) ||
    Object.keys(snapshot.servers).some((name) => !names.includes(name))
  ) {
    throw new TypeError('Agent reset rendering does not match the declared address or selected agents');
  }
  return snapshot;
}

export function planAgentResets<T extends string>(
  before: string | null,
  document: McpDocument,
  previousHashes: Record<string, string>,
  target: T,
) {
  const previous = Object.keys(previousHashes);
  const desired = Object.keys(document.servers);
  if (!desired.length && (before === null || !previous.length)) return { hashes: {} };
  const invalid = (reason: string) =>
    new LayoutMcpError(`${document.path}: ${reason}`, {
      code: 'invalid-document',
      target,
      path: document.path,
      reason,
    });
  let input: unknown;
  try {
    input = before === null ? {} : JSON.parse(before);
  } catch {
    throw invalid('invalid JSON');
  }
  if (!object(input)) throw invalid('expected a configuration object');
  const { section, key } = document;
  const existing = section === undefined ? input : input[section];
  if (existing !== undefined && !object(existing)) throw invalid('expected a reset section');
  const scope = existing ?? {};
  const old = scope[key];
  if (old !== undefined && !object(old)) throw invalid('expected an agent map');
  for (const name of new Set([...previous, ...desired])) {
    const expected = Object.hasOwn(previousHashes, name)
      ? previousHashes[name]
      : serverHash(document.servers[name]);
    if (old && Object.hasOwn(old, name) && serverHash(old[name]) !== expected) {
      throw new LayoutMcpError(`${document.path}: edited agent reset: ${name}`, {
        code: 'edited-agent-reset',
        target,
        path: document.path,
        server: name,
      });
    }
  }
  const merged = mergeMcpServers(scope, document.servers, previous, { key });
  if (!Object.keys(merged.servers).length) delete merged.document[key];
  const next =
    section === undefined
      ? merged.document
      : existing !== undefined || Object.keys(merged.document).length
        ? { ...input, [section]: merged.document }
        : input;
  const content = sameServerConfig(input, next) ? undefined : `${JSON.stringify(next, null, 2)}\n`;
  const hashes = Object.fromEntries(merged.owned.map((name) => [name, serverHash(merged.servers[name])]));
  return { hashes, content };
}
