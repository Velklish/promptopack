import { codexOwnerHome, codexProjectKey, codexUserConfigFile } from '../trust/codex-paths.js';
import { grokPaths, grokProjectTrust, readGrokTrustedFolders } from '../trust/grok.js';
import { codexPersonalSkillCopies } from '../trust/codex-skills.js';
import type { LayoutTarget } from './adapter.js';
import { object as isRecord } from './mcp.js';
import { layoutAdapterRegistry } from './registry.js';
import { parseCodexMcpConfig, readMcpConfigText } from './user-scope-mcp.js';

export const harnesses = Object.freeze(
  layoutAdapterRegistry.list().map((adapter) =>
    Object.freeze({
      ...adapter,
      shared: adapter.target !== 'antigravity',
      commandHooks: adapter.hooks?.path ?? (adapter.target === 'grok' ? '.cursor/hooks.json' : undefined),
    }),
  ),
);
export type HarnessDescriptor = (typeof harnesses)[number];
export function codexProjectTrust(root: string, file = codexUserConfigFile()) {
  const text = readMcpConfigText(file);
  const projects = text && parseCodexMcpConfig(text).projects;
  const project = isRecord(projects) && projects[codexProjectKey(root)];
  return isRecord(project) && project.trust_level === 'trusted';
}
export function startupDiagnostics(
  target: LayoutTarget,
  root: string,
  rules: readonly string[],
  env = process.env,
  skillNames: string[] = [],
) {
  const issues: string[] = [];
  if (target === 'grok') {
    const { trustedFolders, config } = grokPaths(env);
    const trust = grokProjectTrust(readGrokTrustedFolders(trustedFolders), root, { env });
    if (trust.trustState !== 'trusted') issues.push(`Folder trust: ${trust.trustState}`);
    if (rules.some((rule) => rule.length > 10000)) issues.push('Grok may truncate large rules');
    const features = parseCodexMcpConfig(readMcpConfigText(config) ?? '').features;
    if (!isRecord(features) || features.cursor_hook_entries !== true)
      issues.push('Cursor hook entries are disabled');
  }
  if (target === 'codex') {
    const ownerHome = codexOwnerHome(undefined, env);
    if (!codexProjectTrust(root, codexUserConfigFile(ownerHome))) issues.push('Codex project trust required');
    const { copies, errors } = codexPersonalSkillCopies(skillNames, {
      home: env.HOME || env.USERPROFILE,
      ownerHome,
      strict: false,
    });
    issues.push(...errors, ...copies.map(({ path }) => `Personal skill also present: ${path}`));
  }
  return issues;
}
