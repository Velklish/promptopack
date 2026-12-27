import type { LayoutAdapterRenderer } from '../../adapter.js';
import { object, renderMcpJson } from '../../mcp.js';
import { yamlValue } from '../../subagents.js';
import { descriptor } from './descriptor.js';

const path = descriptor.configPath;
export const adapter: LayoutAdapterRenderer = {
  renderAgent: (agent) =>
    `---\nname: ${yamlValue(agent.name)}\ndescription: ${yamlValue(agent.description)}\n---\n\n${agent.prompt}\n`,
  renderMcp(input, { report }) {
    const servers = Object.fromEntries(
      Object.entries(input).flatMap(([name, value]) => {
        if (!object(value) || value.type === 'sse') {
          report({ code: 'unsupported-transport', server: name }, `Unsupported transport: ${name}`);
          return [];
        }
        const { command, args, env, cwd, url, headers } = value;
        if (typeof command === 'string' && /\$\{/.test(JSON.stringify([command, args, cwd]))) {
          report({ code: 'unresolved-placeholder', server: name }, `Use the environment for ${name}`);
          return [];
        }
        const native = typeof command === 'string' ? { command, args, env, cwd } : { serverUrl: url, headers };
        return [[name, JSON.parse(JSON.stringify(native))]];
      }),
    );
    return {
      file: { path, content: renderMcpJson(servers) },
      document: { path, key: 'mcpServers', servers },
      empty: !Object.keys(servers).length,
    };
  },
};
