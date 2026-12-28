import { layoutAdapterRegistry, loadHookFormat } from '../layout/registry.js';
import type { TargetChange } from './hook-journal.js';
import type { HookEntry, HookTarget, Slot } from './hook-plan.js';
import type { WorkspaceHookDiagnostic, WorkspacePreferences } from './options.js';

export type Fields = Record<string, unknown>;
export interface HookFormat {
  preferences?(
    local: string,
    wanted: WorkspacePreferences,
    legacy?: WorkspacePreferences,
  ): {
    projectDocument: (text: string | null, original: string | null) => string | null;
    change: () => TargetChange;
    diagnostics: readonly WorkspaceHookDiagnostic[];
  };
  preferencePath?(local: string): string;
  acceptsLegacyJson?: true;
  path: string;
  empty(): Fields;
  namedGroups?: true;
  accepts(shell: Fields, callback: Fields): boolean;
  groupIndices(list: unknown[], owned: ReadonlySet<number>): number[];
  grouped: boolean;
  slots(event: string, index: number, groups: unknown[], container: string): Slot[];
  matches(a: Fields, b: Fields): boolean;
  append(list: unknown[], entry: HookEntry): void;
  entry(owner: string, event: string, command: string, matcher?: string, group?: string): HookEntry;
}
export function isHookTarget(value: unknown): value is HookTarget {
  return typeof value === 'string' && layoutAdapterRegistry.get(value)?.hooks !== undefined;
}

export function format(target: HookTarget): HookFormat {
  return loadHookFormat(target);
}
