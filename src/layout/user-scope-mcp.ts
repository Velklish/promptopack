import { isUtf8 } from 'node:buffer';
import { lstatSync, readFileSync } from 'node:fs';
import { parse, TomlError } from 'smol-toml';
export function readMcpConfigText(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Expected regular MCP file: ${file}`);
  const bytes = readFileSync(file);
  if (!isUtf8(bytes)) throw new Error(`Expected UTF-8 MCP settings: ${file}`);
  return bytes.toString('utf8');
}

export function parseCodexMcpConfig(text: string) {
  try {
    const config = parse(text, { integersAsBigInt: 'asNeeded' });
    const servers = config.mcp_servers;
    if (
      servers !== undefined &&
      (!servers || typeof servers !== 'object' || Array.isArray(servers) || servers instanceof Date)
    ) {
      throw new Error('Expected mcp_servers table');
    }
    return config;
  } catch (error) {
    if (error instanceof TomlError)
      throw new Error(`Invalid TOML at line / column: ${error.line} / ${error.column}`);
    throw error;
  }
}

function codexConfigEntry(text: string, name: string) {
  const servers = parseCodexMcpConfig(text).mcp_servers;
  return servers && typeof servers === 'object' && !Array.isArray(servers) && !(servers instanceof Date)
    ? servers[name]
    : undefined;
}

export function readCodexUserMcp(file: string, name: string) {
  const text = readMcpConfigText(file);
  return { text, entry: text === null ? undefined : codexConfigEntry(text, name) };
}

export function canAppendCodexMcpTable(text: string, name: string) {
  try {
    codexConfigEntry(`${text}\n\n[mcp_servers.${JSON.stringify(name)}]\n`, name);
    return true;
  } catch {
    return false;
  }
}
export type AgentFlavor = 'claude-code' | 'codex' | 'cursor';
export function readJsonUserMcp(file: string) {
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  const text = readMcpConfigText(file);
  let config: unknown;
  try {
    config = text === null ? {} : JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON: ${file}`);
  }
  if (!record(config) || (Object.hasOwn(config, 'mcpServers') && !record(config.mcpServers))) {
    throw new Error(`Expected JSON object with mcpServers table: ${file}`);
  }
  return { text, config, servers: record(config.mcpServers) ? config.mcpServers : {} };
}
