import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  mcpReporter,
  type LayoutAdapterDescriptor,
  type LayoutAdapterRegistry,
  type LayoutAgentResetAddress,
  type LayoutTarget,
  type McpDocument,
} from './adapter.js';
import { stageContent, type ResourceOwner } from './content.js';
import { sha256, toPosix } from './fs.js';
import { hashEntries, renderAgentResets, snapshotMcpRendering } from './mcp-changes.js';
import { readMcpPolicy, type LayoutDiagnostic, type LayoutMcpPolicy } from './mcp-policy.js';
import { sameServerConfig, valueEnvironmentNames } from './mcp.js';
import { readMcpKeyAddress } from './ownership.js';
import {
  collectWriteTools,
  directory,
  list,
  prepareCompatibleServer,
  prepareServers,
  segment,
  sourceLabel,
  unique,
} from './plan-input.js';
import {
  isBuiltInLayoutTarget,
  legacyAgentResetEntry,
  legacyAgentResetTarget,
  loadRenderer,
  pathsOverlap,
  rulesDir,
} from './registry.js';
import { readRule, selectRuleEntries, type LayoutRule } from './rule-files.js';
import { isSkillHint, renderedSkillFiles, type Activation } from './skill-activation.js';
import { SHARED_DIR, validateSkill } from './skills.js';
import { fields, stringList, type ServerEntry } from './stdio.js';
import { copyEntries } from './writer.js';
export { destination, readHashes, readLayoutState } from './ownership.js';
export { prepareJsonServer, prepareServers } from './plan-input.js';
export { applyLayout } from './publication.js';

export interface LayoutFile {
  path: string;
  content: string | Uint8Array;
  executable?: boolean;
}

export type LayoutResource = { path: string; relativePath: string; owner: ResourceOwner };

export type LayoutNotice = { code: 'skipped-supporting-file'; resource: LayoutResource; symbolic: boolean };

export class LayoutConflictError extends Error {
  constructor(
    readonly output: string,
    readonly first: string | undefined,
    readonly second: string,
  ) {
    super(`Output collision: ${output} (${first ?? '?'} / ${second})`);
  }
}

export interface LayoutInput<T extends string = LayoutTarget> {
  root: string;
  target: T;
  skills: readonly { name: string; dirAbs: string; source?: string; activation?: Activation; hint?: string }[];
  sharedDirs?: readonly { srcAbs: string; source?: string }[];
  subagents: readonly {
    name: string;
    description: string;
    prompt: string;
    model?: string;
    tools?: readonly string[];
    source?: string;
    file?: string;
  }[];
  servers: readonly ServerEntry[];
  rules: readonly LayoutRule[];
  rulesMode?: 'copy' | 'select';
  env?: Readonly<Record<string, string>>;
  scope?: 'all' | 'resources' | 'mcp';
  mcp?: LayoutMcpPolicy;
  supportingFiles?: 'strict' | 'skip-nonregular';
  writeTools?: Readonly<Record<string, { source: string; write: readonly string[] }>>;
}

const planBrand: unique symbol = Symbol('layout plan');

export interface LayoutPlan<T extends string = LayoutTarget> {
  readonly [planBrand]: true;
  root: string;
  files: readonly LayoutFile[];
  rules?: readonly string[];
  resources: readonly LayoutResource[];
  notices: readonly LayoutNotice[];
  diagnostics: readonly LayoutDiagnostic<T>[];
  mcpFingerprints?: {
    path: string;
    current: Readonly<Record<string, string>>;
    legacy?: Readonly<Record<string, string>>;
  };
  requiredVars?: readonly string[];
  writeTools?: readonly { server: string; tool: string }[];
}

export interface LayoutMcpKeyAddress {
  readonly section?: string;
  readonly key: string;
}

export interface LayoutState<T extends string = LayoutTarget> {
  target?: T;
  files: Record<string, string>;
  serverKeys?: Record<string, Record<string, string>>;
  createdMcp?: string[];
  mcpKeyAddresses?: Record<string, LayoutMcpKeyAddress>;
  agentResets?: string[];
  agentResetAddress?: LayoutAgentResetAddress;
  agentResetHashes?: Record<string, string>;
}

export interface LayoutResult<T extends string = LayoutTarget> {
  state: LayoutState<T>;
  written: string[];
  updated: string[];
  removed: string[];
  diagnostics: readonly LayoutDiagnostic<T>[];
}

export interface LayoutChangeSet<T extends string = LayoutTarget> {
  readonly writes: readonly (LayoutFile & { secure: boolean })[];
  readonly removes: readonly string[];
  readonly state: LayoutState<T>;
  readonly diagnostics: readonly LayoutDiagnostic<T>[];
  assertCurrent(): void;
}

export interface LayoutApplyOptions<T extends string = LayoutTarget> {
  stage?: (changes: LayoutChangeSet<T>) => void | Promise<void>;
  publishOwnership?: (state: LayoutState<T>) => void | Promise<void>;
}

export interface Application<T extends string> {
  registry: LayoutAdapterRegistry<T>;
  adapter: LayoutAdapterDescriptor<T>;
  root: string;
  entries: LayoutFile[];
  checkSources: () => void;
  mcp?: McpDocument;
  mcpKeyAddress?: LayoutMcpKeyAddress;
  resets?: McpDocument;
  policy: LayoutMcpPolicy;
  scope: NonNullable<LayoutInput['scope']>;
  diagnostics: LayoutDiagnostic<T>[];
  rulesMode: NonNullable<LayoutInput['rulesMode']>;
}

export const applications = new WeakMap<LayoutPlan<string>, Application<string>>();

export function prepare<T extends string>(value: unknown, registry: LayoutAdapterRegistry<T>): LayoutPlan<T> {
  const input = fields(value, 'layout', [
    'root',
    'target',
    'skills',
    'sharedDirs',
    'servers',
    'subagents',
    'rules',
    'rulesMode',
    'env',
    'writeTools',
    'supportingFiles',
    'scope',
    'mcp',
  ]);
  const { root } = input;
  if (typeof root !== 'string' || !path.isAbsolute(root))
    throw new TypeError('Expected an absolute workspace root');
  const adapter = typeof input.target === 'string' ? registry.get(input.target) : undefined;
  if (!adapter) throw new TypeError('Unsupported layout target');
  const scope = input.scope === undefined ? 'all' : input.scope;
  if (scope !== 'all' && scope !== 'resources' && scope !== 'mcp') throw new TypeError('Invalid layout scope');
  const rulesMode = input.rulesMode === undefined ? 'copy' : input.rulesMode;
  if (rulesMode !== 'copy' && rulesMode !== 'select') throw new TypeError('Invalid layout rule mode');
  const policy = readMcpPolicy(input.mcp);
  if (policy.mode === 'merge' && !adapter.mcpMerge)
    throw new TypeError('Target does not support per-key MCP ownership');
  if (policy.resetInheritedAgents && !adapter.agentResets)
    throw new TypeError('Target does not support inherited agent resets');
  if (
    (policy.comments !== undefined || policy.transportReference !== undefined) &&
    !adapter.acceptsMcpReference
  )
    throw new TypeError('Target does not support MCP comments or a transport reference');
  const renderer = loadRenderer(registry, adapter);
  const diagnostics: LayoutDiagnostic<T>[] = [];
  const report = mcpReporter(adapter, policy, diagnostics);
  const supportingFiles = input.supportingFiles ?? 'strict';
  if (supportingFiles !== 'strict' && supportingFiles !== 'skip-nonregular')
    throw new TypeError('Unknown supporting file policy');
  const skillNames = new Set([SHARED_DIR]);
  const skills = list(input, 'skills').map((entry) => {
    const raw = fields(entry, 'skill', ['name', 'dirAbs', 'source', 'activation', 'hint']);
    const name = segment(raw.name, 'skill');
    unique(skillNames, name, 'skill');
    const dirAbs = directory(raw.dirAbs);
    const source = sourceLabel(raw.source);
    validateSkill(path.join(dirAbs, 'SKILL.md'), name, source);
    const activation = raw.activation ?? 'auto';
    if (activation !== 'auto' && activation !== 'explicit-only' && activation !== 'name-only')
      throw TypeError('Invalid skill activation');
    if (raw.hint !== undefined && !isSkillHint(raw.hint)) throw TypeError('Invalid activation hint');
    const overrides = renderedSkillFiles(dirAbs, activation, {
      codex: adapter.target === 'codex',
      hint: raw.hint,
    });
    return { name, dirAbs, source, overrides };
  });
  const sharedDirs =
    input.sharedDirs === undefined
      ? []
      : list(input, 'sharedDirs').map((entry) => {
          const raw = fields(entry, 'supporting directory', ['srcAbs', 'source']);
          return { srcAbs: directory(raw.srcAbs), source: sourceLabel(raw.source) };
        });
  const agentNames = new Set<string>();
  const subagents = list(input, 'subagents').map((entry) => {
    const raw = fields(entry, 'subagent', [
      'name',
      'description',
      'prompt',
      'model',
      'tools',
      'source',
      'file',
    ]);
    const name = segment(raw.name, 'subagent');
    unique(agentNames, name, 'subagent');
    if (
      typeof raw.description !== 'string' ||
      !raw.description.trim() ||
      typeof raw.prompt !== 'string' ||
      !raw.prompt.trim()
    ) {
      throw new TypeError(`Expected non-empty description and prompt for ${name}`);
    }
    if (
      raw.model !== undefined &&
      (typeof raw.model !== 'string' || !raw.model.trim() || /[\r\n]/.test(raw.model))
    ) {
      throw new TypeError(`Invalid model for ${name}`);
    }
    const tools =
      raw.tools === undefined ? undefined : stringList(raw.tools, `Expected tool names for ${name}`);
    if (tools?.some((tool) => !/^[\w.:-]+$/.test(tool))) throw new TypeError(`Invalid tool name for ${name}`);
    return { name, description: raw.description, prompt: raw.prompt, model: raw.model, tools };
  });
  const ruleEntries = list(input, 'rules');
  const rules = scope === 'mcp' ? [] : selectRuleEntries(ruleEntries);
  const { definitions, resolved, literal } = prepareServers(
    input,
    policy,
    (raw) => prepareCompatibleServer(raw, adapter, renderer, report),
    scope === 'resources',
  );
  const requiredVars = valueEnvironmentNames(
    Object.fromEntries(Object.entries(resolved).filter(([name]) => !literal.has(name))),
  );
  const writeTools =
    input.writeTools === undefined ? undefined : collectWriteTools(input.writeTools, definitions);

  const entries = new Map<string, LayoutFile>();
  const hashes = new Map<string, string>();
  const origins = new Map<string, string>();
  const sources: (() => void)[] = [];
  const resources = new Map<string, LayoutResource>();
  const notices: LayoutNotice[] = [];
  const remember = (rel: string, relativePath: string, owner: ResourceOwner) => {
    const output = toPosix(rel);
    if (!resources.has(output))
      resources.set(output, { path: output, relativePath: toPosix(relativePath), owner });
  };
  const stage = (rel: string, content: string | Uint8Array, executable?: boolean, origin = rel) => {
    const key = toPosix(rel).toLowerCase();
    const digest = sha256(content);
    const previous = entries.get(key);
    if (
      previous &&
      (previous.path !== toPosix(rel) || hashes.get(key) !== digest || previous.executable !== executable)
    ) {
      throw new LayoutConflictError(toPosix(rel), origins.get(key), origin);
    }
    entries.set(key, { path: toPosix(rel), content, ...(executable === undefined ? {} : { executable }) });
    hashes.set(key, digest);
    origins.set(key, origin);
  };
  if (scope !== 'mcp')
    stageContent(
      {
        stage: (rel, content, owner) => {
          stage(rel, content);
          remember(rel, path.basename(rel), owner);
        },
        copyDir(src, dest, owner, origin) {
          const scan = (initial = false) =>
            [
              ...copyEntries(directory(src), dest, {
                regularOnly: supportingFiles === 'strict',
                skipped: (entry) => {
                  if (initial)
                    notices.push({
                      code: 'skipped-supporting-file',
                      symbolic: entry.symbolic,
                      resource: {
                        path: toPosix(entry.rel),
                        relativePath: toPosix(path.relative(dest, entry.rel)),
                        owner,
                      },
                    });
                },
              }),
            ]
              .sort((a, b) => a.rel.localeCompare(b.rel))
              .map(({ src: file, rel }) => ({
                rel,
                content: readFileSync(file),
                executable: (lstatSync(file).mode & 0o111) !== 0,
              }));
          const fingerprint = (files: ReturnType<typeof scan>) =>
            JSON.stringify(files.map(({ rel, content, executable }) => [rel, sha256(content), executable]));
          const files = scan(true);
          const hash = fingerprint(files);
          sources.push(() => {
            if (fingerprint(scan()) !== hash) throw new Error(`Stale source: ${src}`);
          });
          const overrides =
            owner.kind === 'skill' ? skills.find((skill) => skill.name === owner.name)?.overrides : undefined;
          for (const [relative, content] of overrides ?? []) {
            const rel = path.join(dest, relative);
            const existing = files.find((item) => item.rel === rel);
            if (existing) existing.content = Buffer.from(content);
            else files.push({ rel, content: Buffer.from(content), executable: false });
          }
          for (const file of files) {
            stage(file.rel, file.content, file.executable, origin ?? src);
            remember(file.rel, path.relative(dest, file.rel), owner);
          }
        },
      },
      adapter,
      renderer,
      { skills, sharedDirs, subagents },
    );
  if (rulesMode === 'copy')
    for (const [index, rule] of rules.entries()) {
      const bytes = readRule(rule.file);
      const digest = sha256(bytes);
      const name = `${String(index + 1).padStart(4, '0')}.md`;
      const rel = `${rulesDir(adapter.target)}/${name}`;
      const text = bytes.toString('utf8');
      stage(rel, Buffer.from(text).equals(bytes) ? text : bytes);
      sources.push(() => {
        if (
          !lstatSync(rule.file, { throwIfNoEntry: false })?.isFile() ||
          sha256(readFileSync(rule.file)) !== digest
        )
          throw new Error(`Stale source: ${rule.file}`);
      });
    }
  for (const { path: rel } of entries.values()) {
    for (let dir = path.posix.dirname(rel); dir !== '.'; dir = path.posix.dirname(dir)) {
      if (entries.has(dir.toLowerCase())) throw new Error(`Output collision: ${dir} is a parent of ${rel}`);
    }
  }
  assertNoOutputCollision(adapter.configPath, entries.values());
  const rendering =
    scope === 'resources'
      ? undefined
      : renderer.renderMcp(resolved, { policy, literal, report, watchSource: (check) => sources.push(check) });
  const mcp = rendering && snapshotMcpRendering(rendering);
  if (
    scope !== 'resources' &&
    (mcp?.file?.path !== adapter.configPath ||
      (mcp.document && (!adapter.mcpMerge || mcp.document.path !== adapter.configPath)) ||
      (!mcp.document && adapter.mcpMerge && policy.mode !== 'replace'))
  ) {
    throw new TypeError(`MCP rendering does not match layout descriptor: ${adapter.target}`);
  }
  const files = [...entries.values(), ...(mcp && (!mcp.empty || policy.emitEmpty) ? [mcp.file] : [])];
  const mcpFingerprints = mcp?.document && {
    path: mcp.document.path,
    current: hashEntries(mcp.document.servers),
    ...(mcp.legacyHashes && { legacy: mcp.legacyHashes }),
  };
  const result: LayoutPlan<T> = {
    [planBrand]: true,
    root,
    files: files.map((f) => ({
      ...f,
      content: typeof f.content === 'string' ? f.content : Buffer.from(f.content),
    })),
    resources: [...resources.values()],
    notices,
    diagnostics: structuredClone(diagnostics),
    ...(mcpFingerprints && { mcpFingerprints }),
    ...(rules.length ? { rules: rules.map((row) => row.file) } : {}),
    ...(requiredVars.length ? { requiredVars } : {}),
    ...(writeTools ? { writeTools } : {}),
  };
  const resetAddress = adapter.agentResetAddress;
  const resets =
    scope !== 'resources' && resetAddress
      ? renderAgentResets(
          renderer,
          policy.resetInheritedAgents ? subagents.map((agent) => agent.name) : [],
          resetAddress,
        )
      : undefined;
  if (
    resets &&
    adapter.target === legacyAgentResetTarget &&
    Object.values(resets.servers).some((value) => !sameServerConfig(value, legacyAgentResetEntry))
  ) {
    throw new TypeError('OpenCode reset rendering must match its historical reset value');
  }
  const document = policy.mode === 'replace' ? undefined : mcp?.document;
  const mcpKeyAddress =
    document && !isBuiltInLayoutTarget(adapter.target)
      ? readMcpKeyAddress({ section: document.section, key: document.key })
      : undefined;
  applications.set(result, {
    registry,
    adapter,
    root,
    entries: files,
    mcp: document,
    mcpKeyAddress,
    resets,
    policy,
    scope,
    rulesMode,
    diagnostics,
    checkSources: () => {
      for (const check of sources) check();
    },
  });
  return result;
}

function assertNoOutputCollision(rel: string, entries: Iterable<LayoutFile>) {
  for (const file of entries) {
    if (pathsOverlap(rel, file.path)) throw new TypeError(`Output collision: ${rel} overlaps ${file.path}`);
  }
}
