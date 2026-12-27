import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { object as isRecord } from './mcp.js';
import type { LayoutInput } from './plan.js';

export interface SkillSelection {
  requiredSkills: ReadonlySet<string>;
  owners?: ReadonlyMap<string, Record<string, unknown>>;
  choices?: ReadonlyMap<string, Activation>;
  disabled?: ReadonlySet<string>;
}
export function collectSelectedContent(skills: LayoutInput['skills'], selection: SkillSelection) {
  const { required, policyFor } = activationOwners(selection.owners ?? new Map(), selection.requiredSkills);
  for (const name of required)
    if (!skills.some((skill) => skill.name === name)) throw Error(`Missing required skill: ${name}`);
  return skills
    .filter(({ name }) => required.has(name) || !selection.disabled?.has(name))
    .map((skill) => {
      const policy = policyFor(skill.dirAbs, skill.source ?? '', skill.name);
      const { activation, activationHint } = resolveActivation(
        policy,
        required.has(skill.name),
        selection.choices?.get(skill.name),
      );
      return { ...skill, activation, hint: activationHint };
    });
}

export type Activation = 'auto' | 'explicit-only' | 'name-only';
const isActivation = (value: unknown): value is Activation =>
  value === 'auto' || value === 'explicit-only' || value === 'name-only';
export const NAME_ONLY_PLACEHOLDER = '—';
export const SKILL_HINT_MAX_CHARS = 60;

export function isSkillHint(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !/[\r\n]/.test(value) &&
    Array.from(value).length <= SKILL_HINT_MAX_CHARS
  );
}

export type SkillPolicy = {
  sourceExplicit?: boolean;
  autoOnly?: boolean;
  ownerDefault?: Activation;
  declaredMode?: Activation;
  hint?: string;
};

export function activationOwners(
  owners: ReadonlyMap<string, Record<string, unknown>>,
  requiredSkills: ReadonlySet<string>,
) {
  const required = requiredSkills;
  function policyFor(dir: string, owner: string, name: string): SkillPolicy {
    const { doc } = frontmatter(dir);
    const meta = owners.get(owner);
    const policy = metadataPolicy(meta, name);
    return {
      ...policy,
      sourceExplicit: sourceExplicit(dir, doc),
      autoOnly: policy.autoOnly || sourceAutoOnly(dir, doc),
    };
  }
  return { policyFor, required };
}

export function metadataPolicy(meta: Record<string, unknown> | undefined, name: string): SkillPolicy {
  const skills = isRecord(meta?.skills) ? meta.skills : {};
  const item = isRecord(skills.items) ? skills.items[name] : undefined;
  const entry = isRecord(item) ? item : { mode: item };
  const explicit = Array.isArray(meta?.explicitOnlySkills) && meta.explicitOnlySkills.includes(name);
  return {
    autoOnly:
      entry.lock === 'no-manual' || (Array.isArray(meta?.autoOnlySkills) && meta.autoOnlySkills.includes(name)),
    ownerDefault: isActivation(skills.default) ? skills.default : 'auto',
    declaredMode: isActivation(entry.mode) ? entry.mode : explicit ? 'explicit-only' : undefined,
    hint: entry.mode === 'name-only' && isSkillHint(entry.hint) ? entry.hint : undefined,
  };
}

export type ActivationLock = 'source' | 'required' | 'auto';

export function resolveActivation(
  { sourceExplicit: source, declaredMode, ownerDefault, autoOnly, hint }: SkillPolicy,
  required: boolean,
  local?: Activation,
) {
  const activationLocked: ActivationLock | undefined = source
    ? 'source'
    : required
      ? 'required'
      : autoOnly
        ? 'auto'
        : undefined;
  let defaultActivation = declaredMode ?? ownerDefault ?? 'auto';
  if (source) defaultActivation = 'explicit-only';
  else if (required) defaultActivation = 'auto';
  else if (autoOnly && defaultActivation === 'explicit-only') defaultActivation = 'auto';
  const activation =
    source || required || (autoOnly && local === 'explicit-only')
      ? defaultActivation
      : (local ?? defaultActivation);
  return {
    activation,
    activationHint: activation === 'name-only' ? hint : undefined,
    defaultActivation,
    activationLocked,
  };
}

const policyFile = 'agents/openai.yaml';
const policyKey = ['policy', 'allow_implicit_invocation'];
function policyText(dir: string) {
  const parent = lstatSync(path.join(dir, 'agents'), { throwIfNoEntry: false });
  if (!parent) return '';
  if (!parent.isDirectory()) throw Error('Invalid skill policy directory');
  const file = path.join(dir, policyFile);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return '';
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Invalid skill policy file');
  return readFileSync(file, 'utf8');
}

function frontmatter(dir: string) {
  const file = path.join(dir, 'SKILL.md');
  if (!lstatSync(dir).isDirectory()) throw Error('Invalid skill directory');
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Invalid skill source file');
  const text = readFileSync(file, 'utf8');
  const match = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?\r?\n)---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) throw new Error(`Invalid SKILL.md: ${dir}`);
  const doc = parseDocument(match[2]);
  if (doc.errors.length) throw doc.errors[0];
  return { text, match, doc };
}

export function sourceAutoOnly(dir: string, doc = frontmatter(dir).doc) {
  return doc.get('user-invocable') === false;
}

export function sourceExplicit(dir: string, doc = frontmatter(dir).doc) {
  const policy = parseDocument(policyText(dir));
  if (policy.errors.length) throw policy.errors[0];
  return doc.get('disable-model-invocation') === true || policy.getIn(policyKey) === false;
}

export function renderedSkillFiles(
  dir: string,
  activation: Activation,
  { codex, hint }: { codex: boolean; hint?: string },
) {
  const files = new Map<string, string>();
  if (activation === 'auto') return files;
  const { text, match, doc } = frontmatter(dir);
  if (activation === 'name-only' || doc.get('disable-model-invocation') !== true) {
    if (activation === 'name-only') doc.set('description', hint ?? NAME_ONLY_PLACEHOLDER);
    else doc.set('disable-model-invocation', true);
    const header = doc.toString({ lineWidth: 0 }).replaceAll('\n', match[1].endsWith('\r\n') ? '\r\n' : '\n');
    files.set('SKILL.md', match[1] + header + text.slice(match[1].length + match[2].length));
  }
  if (activation === 'explicit-only' && codex) {
    const policy = parseDocument(policyText(dir));
    if (policy.errors.length) throw policy.errors[0];
    policy.setIn(policyKey, false);
    files.set(policyFile, policy.toString());
  }
  return files;
}
