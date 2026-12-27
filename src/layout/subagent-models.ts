import { execFile } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { object as isRecord } from './mcp.js';
export type EffortLevels = Readonly<Record<string, readonly string[]>>;

const commands = {
  codex: ['codex', 'debug', 'models'],
  cursor: ['agent', 'models'],
  opencode: ['opencode', 'models', '--standalone'],
};
type Model = { id: string; name?: string; efforts?: string[] };

export function parseModels(client: string, stdout: string, effortLevels: EffortLevels) {
  const models = new Map<string, Model>();
  function add(id: string, name?: unknown, efforts?: string[]) {
    if (models.has(id) || id.length > 256 || !/^[\w][\w.+:-]*(?:\/[\w][\w.+:-]*)*$/.test(id)) return;
    const label =
      typeof name === 'string' &&
      /^[\p{L}\p{N} .()+_,:·/–-]{1,120}$/u.test(name) &&
      !/(:\/\/|\b(?:bearer|password|token|secret|api[_ -]?key)\b)/i.test(name)
        ? name
        : undefined;
    models.set(id, { id, name: label, efforts });
  }
  if (client === 'codex') {
    const data: unknown = JSON.parse(stdout);
    const rows = isRecord(data) ? data.models : data;
    if (!Array.isArray(rows)) throw new Error('Invalid model list.');
    const allowed = effortLevels[client] ?? [];
    for (const row of rows) {
      if (!isRecord(row) || row.visibility !== 'list' || typeof row.slug !== 'string') continue;
      const levels = row.supported_reasoning_levels;
      add(
        row.slug,
        row.display_name,
        allowed.filter(
          (effort) =>
            Array.isArray(levels) && levels.some((level) => isRecord(level) && level.effort === effort),
        ),
      );
    }
  } else {
    for (const raw of stdout.split('\n')) {
      const line = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim();
      if (client === 'cursor') {
        const match = /^([\w.+:-]+)\s+-\s+(.+)$/.exec(line);
        if (match) add(match[1], match[2]);
      } else if (line.includes('/')) add(line);
    }
  }
  return [...models.values()];
}

export async function subagentModels(root: string, client: unknown, effortLevels: EffortLevels) {
  if (typeof client !== 'string' || !Object.hasOwn(commands, client)) throw new Error('Invalid client.');
  const [file, ...args] = commands[client as keyof typeof commands];
  const workspace = realpathSync(root);
  const outside = (file: string) => {
    const rel = path.relative(workspace, realpathSync(file));
    return path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep);
  };
  const binary = process.platform === 'win32' ? file + '.exe' : file;
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter((dir) => {
    if (!path.isAbsolute(dir)) return false;
    try {
      if (!outside(dir)) return false;
      return outside(path.join(dir, binary));
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  });
  const cwd = mkdtempSync(path.join(tmpdir(), 'pack-models-'));
  try {
    if (!outside(cwd)) throw new Error('Unsafe directory.');
    const env: NodeJS.ProcessEnv = { PATH: dirs.join(path.delimiter) };
    for (const key of [
      'HOME',
      'USERPROFILE',
      'SystemRoot',
      'LOCALAPPDATA',
      'APPDATA',
      'CODEX_HOME',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_CACHE_HOME',
      'LANG',
    ])
      if (process.env[key]) env[key] = process.env[key];
    const command = promisify(execFile)(binary, args, {
      cwd,
      env,
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
      killSignal: 'SIGKILL',
      windowsHide: true,
    });
    command.child.stdin?.end();
    return parseModels(client, (await command).stdout, effortLevels);
  } catch {
    throw new Error('Model list unavailable.');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
