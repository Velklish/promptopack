import { realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { entry, statOf } from '../delivery/layout-journal.js';
import { isName, type ResolvedExternalSkillEntry } from './external-skills.js';
import { readModule, type ModuleHostPolicy } from './manifest.js';
import type { BaseSelection } from './selection.js';
import { readText } from './store.js';

export interface ModuleValidationContext {
  readonly owner: string;
  readonly dir: string;
  readonly baseSelection: BaseSelection | null;
  readText(relative: string): string;
  readJson(relative: string): unknown;
  skillExists(name: string, options?: { includeExternal?: boolean }): boolean;
  listExternalSkills(): readonly ResolvedExternalSkillEntry[];
}

export interface ModuleValidationIssue {
  readonly path?: string;
  readonly message: string;
}
export interface ModuleSectionValidator {
  readonly key: string;
  validate(value: unknown, context: ModuleValidationContext): readonly ModuleValidationIssue[];
}

function present(dir: string, relative: string) {
  if (!statOf(entry(dir, relative))) return false;
  readText(dir, relative);
  return true;
}

export function validateModuleSections(
  directory: string,
  validators: readonly ModuleSectionValidator[],
  options: {
    policy?: ModuleHostPolicy;
    baseSelection?: BaseSelection | null;
    externalSkills?: readonly ResolvedExternalSkillEntry[];
    local?: boolean;
  } = {},
): ModuleValidationIssue[] {
  const dir = realpathSync(directory);
  const meta = readModule(dir, options.policy, options.local);
  const external = (meta.externalSkills ?? []).map((source): ResolvedExternalSkillEntry => {
    const resolved = options.externalSkills?.find((item) => {
      if (item.status !== 'resolved') return false;
      const { dir, resolvedSha, status, ...coordinates } = item;
      return isDeepStrictEqual(coordinates, source);
    });
    return resolved ?? { ...source, status: 'external-unverified' };
  });
  const context: ModuleValidationContext = {
    dir,
    owner: meta.name,
    baseSelection: options.baseSelection ?? null,
    readText: (rel) => readText(dir, rel),
    readJson: (rel) => JSON.parse(readText(dir, rel)),
    listExternalSkills: () => external,
    skillExists(name, { includeExternal = true } = {}) {
      if (!isName(name)) return false;
      if (present(dir, `skills/${name}/SKILL.md`)) return true;
      return (
        includeExternal &&
        external.some((source) => {
          if (source.exclude?.includes(name) || (source.skills && !source.skills.includes(name))) return false;
          if (source.status === 'external-unverified') return source.skills?.includes(name) ?? false;
          return present(source.dir, `${name}/SKILL.md`);
        })
      );
    },
  };
  return (meta.declaredExtensions ?? []).flatMap((key) => {
    const validator = validators.find((v) => v.key === key);
    if (!validator) return [{ path: key, message: `Extension not loaded: ${key}` }];
    return validator.validate(meta[key], context).map((issue) => ({ ...issue, path: issue.path ?? key }));
  });
}
