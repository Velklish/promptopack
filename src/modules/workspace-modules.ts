import { realpathSync } from 'node:fs';
import path from 'node:path';
import { entry, statOf } from '../delivery/layout-journal.js';
import { sha256 } from '../layout/fs.js';
import { object } from '../layout/mcp.js';
import { fields } from '../layout/stdio.js';
import { canonicalRepo, isName, isSha, sourceRef } from './external-skills.js';
import type { ModuleHostPolicy } from './manifest.js';
import { readText } from './store.js';

export const workspaceFile = '.agents/workspace.json';
const localFile = 'modules.local.json';
const workspaceKeys = [
  'schemaVersion',
  'version',
  'distribution',
  'modules',
  'tools',
  'extensions',
  'nodeVersion',
  'overrides',
  'recommendations',
];

export interface WorkspaceModuleEntry {
  readonly name: string;
  readonly repo: string;
  readonly tag: string;
  readonly releaseSha?: string;
  readonly role?: 'base';
  readonly default?: boolean;
}

export class ModuleSelectionError extends Error {
  readonly code: 'fields' | 'name' | 'default' | 'releaseSha' | 'host';

  constructor(code: ModuleSelectionError['code'], message: string, cause?: unknown) {
    super(message, { cause });
    this.code = code;
  }
}

function moduleEntry(raw: unknown, local: boolean, policy: ModuleHostPolicy): WorkspaceModuleEntry {
  if (!object(raw) || [raw.name, raw.repo, raw.tag].some((field) => typeof field !== 'string' || !field.trim()))
    throw new ModuleSelectionError('fields', 'Expected module name, repo and tag');
  const {
    name,
    repo,
    tag,
    releaseSha,
    role,
    default: enabled,
  } = fields(raw, 'module', ['name', 'repo', 'tag', 'role', 'default', 'releaseSha']);
  if (!isName(name)) throw new ModuleSelectionError('name', 'Invalid workspace module name');
  if (releaseSha !== undefined && !isSha(releaseSha))
    throw new ModuleSelectionError('releaseSha', `Invalid releaseSha: ${name}`);
  if (enabled !== undefined && typeof enabled !== 'boolean')
    throw new ModuleSelectionError('default', `Invalid default: ${name}`);
  if (
    role !== undefined &&
    (role !== 'base' ||
      local ||
      enabled === false ||
      (policy.mandatoryBaseName && name !== policy.mandatoryBaseName))
  )
    throw Error(`Invalid workspace base: ${name}`);
  try {
    canonicalRepo(repo, policy);
  } catch (cause) {
    throw new ModuleSelectionError('host', `Invalid repository or origin: ${name}`, cause);
  }
  return { name, repo: String(repo), tag: sourceRef(tag), role, default: enabled, releaseSha };
}

export function workspaceModules(root: string, policy: ModuleHostPolicy) {
  root = realpathSync(root);
  if (statOf(path.join(root, 'modules.lock'))) throw Error(`Expected ${workspaceFile} without modules.lock`);
  const shared = readText(root, workspaceFile);
  const local = statOf(entry(root, localFile)) ? readText(root, localFile) : null;
  const state = fields(JSON.parse(shared), workspaceFile, [
    ...workspaceKeys,
    ...(policy.passthroughWorkspaceKeys ?? []),
  ]);
  if (state.schemaVersion !== 3 || (state.version !== undefined && state.version !== 1))
    throw Error('Invalid workspace version');
  const personal = local === null ? {} : fields(JSON.parse(local), localFile, ['modules']);
  const seen = new Set<string>();
  const catalog = [state, personal].flatMap(({ modules = [] }, index) => {
    if (!Array.isArray(modules)) throw Error('Invalid modules list');
    const source = index ? localFile : workspaceFile;
    return modules.map((raw) => {
      const item = moduleEntry(raw, index === 1, policy);
      if (seen.has(item.name)) throw Error(`Duplicate module: ${item.name}`);
      seen.add(item.name);
      return { ...item, source };
    });
  });
  const bases = catalog.filter((item) => item.role === 'base');
  if (bases.length > 1 || (policy.mandatoryBaseName && !bases.length))
    throw Error('Expected exactly one workspace base');
  const revision = sha256(JSON.stringify([shared, local]));
  return { state, revision, base: bases[0], modules: catalog.filter((item) => !item.role) };
}

export function choices(value: unknown = {}): Record<string, boolean> {
  if (!object(value) || Object.entries(value).some(([key, on]) => !isName(key) || typeof on !== 'boolean'))
    throw Error('Expected module names mapped to booleans');
  return Object.assign(Object.create(null), value);
}
