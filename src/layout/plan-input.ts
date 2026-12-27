import { lstatSync } from 'node:fs';
import path from 'node:path';
import { type LayoutAdapterDescriptor, type LayoutAdapterRenderer, type McpContext } from './adapter.js';
import { type LayoutMcpPolicy } from './mcp-policy.js';
import { object, resolveEnvironment, writeToolRecord } from './mcp.js';
import { fields, preparedServer, serverFields, stringList } from './stdio.js';

export function list(input: Record<string, unknown>, key: string) {
  const value = input[key];
  if (!Array.isArray(value)) throw new TypeError(`Expected an array: ${key}`);
  return Array.from(
    { length: value.length },
    (_, i) => Object.getOwnPropertyDescriptor(value, i)?.value as unknown,
  );
}

export function segment(value: unknown, label: string) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(value) || value.endsWith('.')) {
    throw new TypeError(`Expected a safe ${label} name: ${String(value)}`);
  }
  return value;
}

export function unique(seen: Set<string>, name: string, label: string) {
  const key = name.toLowerCase();
  if (seen.has(key)) throw new TypeError(`Duplicate ${label}: ${name}`);
  seen.add(key);
}

export function directory(value: unknown) {
  if (
    typeof value !== 'string' ||
    !path.isAbsolute(value) ||
    !lstatSync(value, { throwIfNoEntry: false })?.isDirectory()
  ) {
    throw new TypeError(`Expected an absolute regular source directory: ${String(value)}`);
  }
  return value;
}

export function sourceLabel(value: unknown) {
  if (value !== undefined && typeof value !== 'string') throw new TypeError('Expected a source label');
  return value;
}

export function prepareServers(
  input: Record<string, unknown>,
  policy: LayoutMcpPolicy,
  compatible: (raw: Record<string, unknown>) => Record<string, unknown> | undefined,
  skip = false,
) {
  const serverEntries = list(input, 'servers');
  const serverNames = new Set<string>();
  const literal = new Set<string>();
  const definitions = Object.fromEntries(
    (skip ? [] : serverEntries).flatMap((entry) => {
      const raw = fields(entry, 'server', ['name', 'definition', 'source', 'placeholders']);
      if (typeof raw.name !== 'string' || !raw.name.trim()) throw new TypeError('Expected a server name');
      const name = raw.name;
      unique(serverNames, name, 'server');
      if (raw.placeholders !== undefined && raw.placeholders !== 'native' && raw.placeholders !== 'literal')
        throw new TypeError('Invalid server placeholder policy');
      if ((raw.placeholders ?? policy.placeholders) === 'literal') literal.add(name);
      if (policy.compatibility !== 'report') return [preparedServer(entry)];
      const definition = compatible(raw);
      return definition ? [[name, definition] as const] : [];
    }),
  );
  const env = input.env === undefined ? undefined : environment(input.env);
  const resolved = env
    ? Object.fromEntries(
        Object.entries(definitions).flatMap(([name, definition]) => {
          if (literal.has(name)) return [[name, definition] as const];
          const raw = { name, definition: resolveEnvironment(definition, env) };
          if (policy.compatibility !== 'report') return [preparedServer(raw)];
          const next = compatible(raw);
          return next ? [[name, next] as const] : [];
        }),
      )
    : definitions;
  return { definitions, resolved, literal };
}

export function prepareJsonServer(raw: Record<string, unknown>) {
  sourceLabel(raw.source);
  const value = raw.definition;
  const doc = fields(value, 'definition', object(value) ? Object.keys(value) : []);
  return Object.fromEntries(
    Object.entries(doc)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, jsonData(value)]),
  );
}

export function prepareCompatibleServer(
  raw: Record<string, unknown>,
  adapter: LayoutAdapterDescriptor<string>,
  renderer: LayoutAdapterRenderer,
  report: McpContext['report'],
) {
  if (adapter.preservesServerSettings) return prepareJsonServer(raw);
  const name = String(raw.name);
  sourceLabel(raw.source);
  const value = raw.definition;
  const doc = fields(value, 'definition', object(value) ? Object.keys(value) : []);
  renderer.reviewServer?.(name, doc, report);
  const command = typeof doc.command === 'string' && !!doc.command.trim();
  const url = typeof doc.url === 'string' && !!doc.url.trim();
  if (
    (doc.command === undefined || typeof doc.command === 'string') &&
    (doc.url === undefined || typeof doc.url === 'string') &&
    !command &&
    !url
  ) {
    report({ code: 'unsupported-transport', server: name }, `${name}: missing command or url`);
    return undefined;
  }
  const known: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(doc)) {
    if (value === undefined) continue;
    if (key === 'tool_timeout_sec' && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
      report(
        { code: 'invalid-timeout', server: name, field: key },
        `${name}: invalid ${key}`,
        !adapter.reportsInvalidTimeout,
      );
    } else if (
      (command && ['headers', 'http_headers_helper'].includes(key)) ||
      (url && ['args', 'env'].includes(key))
    )
      continue;
    else if (serverFields.includes(key)) known[key] = value;
    else dropped.push(key);
  }
  if (dropped.length)
    report(
      { code: 'unsupported-fields', server: name, keys: dropped },
      `${name}: unsupported fields ${dropped.join(', ')}`,
    );
  const [, definition] = preparedServer({ name, definition: known });
  return definition;
}

function jsonData(value: unknown, ancestors = new Set<unknown>()): unknown {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return value;
  if (ancestors.has(value)) throw new TypeError('Expected acyclic JSON server settings');
  ancestors.add(value);
  try {
    if (Array.isArray(value))
      return Array.from({ length: value.length }, (_, i) =>
        jsonData(Object.getOwnPropertyDescriptor(value, i)?.value, ancestors),
      );
    const data = fields(value, 'server settings', object(value) ? Object.keys(value) : []);
    return Object.fromEntries(Object.entries(data).map(([key, item]) => [key, jsonData(item, ancestors)]));
  } finally {
    ancestors.delete(value);
  }
}

function environment(value: unknown) {
  const raw = fields(value, 'env', object(value) ? Object.keys(value) : []);
  return Object.fromEntries(
    Object.entries(raw).map(([name, entry]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof entry !== 'string')
        throw new TypeError('Expected named string environment values');
      return [name, entry];
    }),
  );
}

export function collectWriteTools(value: unknown, servers: Record<string, unknown>) {
  const names = Object.keys(servers);
  const records = fields(value, 'write tools', names);
  return names.flatMap((server) => {
    const entry = fields(records[server], `write tools for ${server}`, ['source', 'write']);
    if (!writeToolRecord(entry)) throw new TypeError(`Invalid write tools for ${server}`);
    return [...new Set(stringList(entry.write, `Expected write tool names for ${server}`))].map((tool) => ({
      server,
      tool,
    }));
  });
}
