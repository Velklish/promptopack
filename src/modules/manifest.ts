import { realpathSync } from 'node:fs';
import { object } from '../layout/mcp.js';
import { fields } from '../layout/stdio.js';
import { externalSkill, isName, type ExternalSkillSource } from './external-skills.js';
import { readText } from './store.js';

export interface DeclarationHeadingSpec {
  readonly heading: string;
  readonly columns: readonly [string, string, string];
}

export interface ModuleHostPolicy {
  readonly mandatoryBaseName?: string;
  readonly allowedRepoOrigins?: readonly string[];
  readonly declarationHeadings?: readonly DeclarationHeadingSpec[];
  readonly tagHeadings?: readonly string[];
  readonly passthroughManifestFields?: readonly string[];
  readonly passthroughWorkspaceKeys?: readonly string[];
  readonly hostExtensionManifestKey?: string;
  readonly resolveGitAuth?: (repoUrl: string) => Readonly<Record<string, string>> | undefined;
}

export interface ModuleManifest extends Record<string, unknown> {
  readonly name: string;
  readonly version: string;
  readonly schemaVersion?: 1 | 2 | 3;
  readonly baseContract?: '1' | '2';
  readonly minCli?: string;
  readonly role?: 'base';
  readonly workspaceOnly?: boolean;
  readonly rules?: readonly string[];
  readonly externalSkills?: readonly ExternalSkillSource[];
  readonly declaredExtensions?: readonly string[];
  readonly appliesTo?: { tags?: string[]; gitlabGroups?: string[]; markers?: string[] };
}

const standard = [
  'schemaVersion',
  'name',
  'version',
  'baseContract',
  'minCli',
  'role',
  'workspaceOnly',
  'machineHooks',
  'diagnostics',
  'description',
  'owners',
  'gitlabGroups',
  'rules',
  'review',
  'skills',
  'externalSkills',
  'explicitOnlySkills',
  'requiredEnv',
  'appliesTo',
  'requires',
  'supersedes',
  'budget',
  'declaredExtensions',
  'movedRepos',
];
const forbidden = ['installer', 'ownerNamespace', 'legacyStableHomeKey'];
export const isVersion = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-rc\.\d+)?$/.test(value);
const file = (value: unknown) => typeof value === 'string' && value.split('/').every(isName);

function expect(valid: unknown, key: string): asserts valid {
  if (!valid) throw Error(`Invalid module.json: ${key}`);
}

function validateHooks(value: unknown) {
  const { files, agents } = fields(value, 'machineHooks', ['files', 'agents']);
  expect(Array.isArray(files) && files.length && files.every(file), 'machineHooks.files');
  const scripts = files.map((f) => f.split('/').at(-1));
  expect(new Set(scripts.map((s) => s.toLowerCase())).size === files.length, 'duplicate script');
  const groups = fields(agents, 'machineHooks.agents', ['claude-code', 'codex', 'cursor']);
  expect(Object.keys(groups).length, 'machineHooks.agents');
  for (const group of Object.values(groups)) {
    const { args, hooks } = fields(group, 'agent', ['args', 'hooks']);
    expect(Array.isArray(args) && args.every((a) => typeof a === 'string' && /^[\w.-]+$/.test(a)), 'args');
    expect(Array.isArray(hooks) && hooks.length, 'hooks');
    const owners = new Set<string>();
    for (const raw of hooks) {
      const { owner, event, script, matcher, timeout, stopGate, released } = fields(raw, 'hook', [
        'owner',
        'event',
        'script',
        'matcher',
        'timeout',
        'stopGate',
        'released',
      ]);
      expect(isName(owner) && !owners.has(owner) && isName(event) && scripts.includes(script), 'hook');
      owners.add(owner);
      expect(matcher === undefined || typeof matcher === 'string', 'matcher');
      expect(
        timeout === undefined || (typeof timeout === 'number' && Number.isSafeInteger(timeout) && timeout > 0),
        'timeout',
      );
      expect(
        (stopGate === undefined && released === undefined) ||
          (stopGate === true && event === 'Stop' && released === 'preserve'),
        'stopGate',
      );
    }
  }
}

function validateSignals(value: unknown) {
  const {
    tags = [],
    markers = [],
    gitlabGroups = [],
  } = fields(value, 'appliesTo', ['tags', 'markers', 'gitlabGroups']);
  expect(Array.isArray(tags) && tags.every((t) => isName(t) && t === t.toLowerCase()), 'appliesTo.tags');
  expect(
    Array.isArray(markers) &&
      markers.every(
        (m) =>
          typeof m === 'string' &&
          !/[\\:\0]/.test(m) &&
          m.split('/').every((p) => p && p !== '.' && p !== '..'),
      ),
    'appliesTo.markers',
  );
  expect(
    Array.isArray(gitlabGroups) &&
      gitlabGroups.every((g) => typeof g === 'string' && file(g.replace(/\/+$/, ''))),
    'appliesTo.gitlabGroups',
  );
}

export function parseModuleManifest(
  value: unknown,
  policy: ModuleHostPolicy = {},
  local = false,
): ModuleManifest {
  expect(object(value), 'object');
  const {
    schemaVersion,
    name,
    version,
    baseContract,
    minCli,
    role,
    rules,
    workspaceOnly,
    machineHooks,
    diagnostics,
    declaredExtensions = [],
    externalSkills,
  } = value;
  const allowed = [...standard, ...(policy.passthroughManifestFields ?? [])];
  expect(
    Array.isArray(declaredExtensions) &&
      declaredExtensions.every((key) => isName(key) && !allowed.includes(key)) &&
      new Set(declaredExtensions).size === declaredExtensions.length,
    'declaredExtensions',
  );
  for (const key of Object.keys(value))
    expect(!forbidden.includes(key) && (allowed.includes(key) || declaredExtensions.includes(key)), key);
  expect(isName(name), 'name');
  expect(isVersion(version), 'version');
  if (baseContract !== undefined || schemaVersion !== 3)
    expect(baseContract === '1' || baseContract === '2', 'baseContract');
  if (schemaVersion === 3) {
    expect(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name), 'name');
    expect(isVersion(minCli) && (version.includes('-') || !minCli.includes('-')), 'minCli');
    expect(
      role === undefined ||
        (role === 'base' && !local && (!policy.mandatoryBaseName || name === policy.mandatoryBaseName)),
      'role',
    );
    expect(workspaceOnly === undefined || typeof workspaceOnly === 'boolean', 'workspaceOnly');
  } else {
    expect(schemaVersion === undefined || schemaVersion === 1 || schemaVersion === 2, 'schemaVersion');
    expect(
      [role, workspaceOnly, diagnostics, machineHooks].every((item) => item === undefined),
      'version 3 fields',
    );
  }
  if (local)
    expect(
      !['commands', 'machineHooks', 'diagnostics'].some((key) => Object.hasOwn(value, key)),
      'local executable',
    );
  if (machineHooks !== undefined) validateHooks(machineHooks);
  if (diagnostics !== undefined) {
    const { doctor, smoke } = fields(diagnostics, 'diagnostics', ['doctor', 'smoke']);
    expect(file(doctor) && file(smoke), 'diagnostics');
  }
  if (rules !== undefined) expect(Array.isArray(rules) && rules.every(file), 'rules');
  if (value.appliesTo !== undefined) validateSignals(value.appliesTo);
  if (value.requires !== undefined) expect(object(value.requires), 'requires');
  if (externalSkills !== undefined) expect(Array.isArray(externalSkills), 'externalSkills');
  return {
    ...value,
    name,
    version,
    ...(externalSkills && { externalSkills: externalSkills.map((item) => externalSkill(item, policy)) }),
  };
}

export function readModule(dir: string, policy?: ModuleHostPolicy, local = false, legacyBaseName?: string) {
  const data = JSON.parse(readText(realpathSync(dir), legacyBaseName ? 'base.json' : 'module.json'));
  return parseModuleManifest(legacyBaseName ? { name: legacyBaseName, ...data } : data, policy, local);
}
