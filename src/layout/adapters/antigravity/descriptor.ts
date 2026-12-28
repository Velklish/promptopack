import type { LayoutAdapterDescriptor } from '../../adapter.js';

export const descriptor = {
  target: 'antigravity',
  skillsDir: '.agents/skills',
  agentsDir: '.agents/antigravity/agents',
  ext: 'md',
  configPath: '.agents/mcp_config.json',
  mcpMerge: true,
  preservesServerSettings: false,
  reportsInvalidTimeout: false,
  acceptsMcpReference: false,
  agentResets: false,
  hooks: { path: '.agents/hooks.json', preferences: false },
} satisfies LayoutAdapterDescriptor<'antigravity'>;
