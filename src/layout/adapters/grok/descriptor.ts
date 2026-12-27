import type { LayoutAdapterDescriptor } from '../../adapter.js';

// Unified Grok reads the Cursor workspace. It has a separate account trust store.
export const descriptor = {
  target: 'grok',
  skillsDir: '.cursor/skills',
  agentsDir: '.cursor/agents',
  ext: 'md',
  configPath: '.cursor/mcp.json',
  mcpMerge: true,
  preservesServerSettings: true,
  reportsInvalidTimeout: false,
  acceptsMcpReference: false,
  agentResets: false,
} satisfies LayoutAdapterDescriptor<'grok'>;
