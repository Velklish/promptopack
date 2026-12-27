import type { LayoutTarget } from './adapter.js';
import { environmentNames } from './mcp.js';
import { planLayout, type LayoutInput, type LayoutMcpPolicy } from './plan.js';
import { planSharedMcpLayout } from './shared-mcp.js';

export const MCP_SECRET_PREFIX = 'MCP_SECRET_';
export interface NormalizedMcpInput {
  name: string;
  definition: Record<string, unknown>;
  source?: string;
  personal?: boolean;
  readers?: readonly LayoutTarget[];
  overrides?: Partial<Record<LayoutTarget, Record<string, unknown>>>;
}
export interface McpPolicy {
  cli?: string;
  secretPrefix?: string;
  allowPersonalInShared?: boolean;
  allowLocalMcp?: boolean;
  native?: Partial<Record<LayoutTarget, LayoutMcpPolicy>>;
  approve?: (target: LayoutTarget, server: NormalizedMcpInput) => boolean;
}
export function prepareMcp(
  inputs: readonly NormalizedMcpInput[],
  readers: readonly LayoutTarget[],
  policy: McpPolicy = {},
) {
  const cli = policy.cli ?? 'promptopack';
  const secret = policy.secretPrefix ?? MCP_SECRET_PREFIX;
  if (!/^[\w][\w.-]*$/.test(cli) || !/^[a-z_]\w*$/i.test(secret)) throw Error('Invalid MCP prefix');
  const names = new Set<string>();
  const shared: LayoutInput['servers'][number][] = [];
  const native = new Map(readers.map((reader) => [reader, [] as LayoutInput['servers'][number][]]));
  const excludedFromShared: string[] = [];
  for (const input of inputs) {
    if (!input.name.trim() || names.has(input.name)) throw Error(`Invalid or duplicate server: ${input.name}`);
    names.add(input.name);
    const restricted =
      input.personal ||
      environmentNames(input.definition).some((key) => key.toUpperCase().startsWith(secret.toUpperCase()));
    let share =
      readers.length > 0 &&
      (!restricted || policy.allowPersonalInShared) &&
      !Object.keys(input.overrides ?? {}).length;
    for (const [reader, list] of native) {
      const definition = input.overrides?.[reader] ?? input.definition;
      if (
        (input.personal && policy.allowLocalMcp === false) ||
        (input.readers && !input.readers.includes(reader)) ||
        (policy.approve && !policy.approve(reader, { ...input, definition }))
      ) {
        share = false;
        continue;
      }
      if (reader !== 'claude')
        list.push({
          name: reader === 'codex' ? `${cli}-${input.name}` : input.name,
          definition,
          source: input.source,
        });
    }
    if (share) shared.push({ name: input.name, definition: input.definition, source: input.source });
    else excludedFromShared.push(input.name);
  }
  return { shared, native, excludedFromShared };
}
export function planProjectMcp(
  root: string,
  target: LayoutTarget,
  inputs: readonly NormalizedMcpInput[],
  policy: McpPolicy = {},
) {
  const catalog = prepareMcp(inputs, [target], policy);
  const servers = target === 'claude' ? catalog.shared : catalog.native.get(target)!;
  return planLayout({
    root,
    target,
    scope: 'mcp',
    skills: [],
    rules: [],
    subagents: [],
    servers,
    mcp: policy.native?.[target],
  });
}
export function prepareSharedMcpPlan(
  root: string,
  inputs: readonly NormalizedMcpInput[],
  readers: readonly LayoutTarget[],
  policy?: McpPolicy,
) {
  return planSharedMcpLayout({ root, servers: prepareMcp(inputs, readers, policy).shared });
}
