import type { LayoutAdapterRegistry } from './adapter.js';
import { prepare, type LayoutInput, type LayoutPlan } from './engine.js';
import { layoutAdapterRegistry } from './registry.js';
export { applyLayout, LayoutConflictError, readLayoutState } from './engine.js';
export type {
  LayoutApplyOptions,
  LayoutChangeSet,
  LayoutFile,
  LayoutInput,
  LayoutMcpKeyAddress,
  LayoutNotice,
  LayoutPlan,
  LayoutResource,
  LayoutResult,
  LayoutState,
} from './engine.js';
export { LayoutMcpError } from './mcp-policy.js';
export type { LayoutDiagnostic, LayoutMcpPolicy } from './mcp-policy.js';
export type { LayoutRule } from './rule-files.js';

export function parseLayout(value: unknown): LayoutPlan;
export function parseLayout<T extends string>(
  value: unknown,
  registry: LayoutAdapterRegistry<T>,
): LayoutPlan<T>;
export function parseLayout(
  value: unknown,
  registry: LayoutAdapterRegistry<string> = layoutAdapterRegistry,
): LayoutPlan<string> {
  return prepare(value, registry);
}

export function planLayout(input: LayoutInput): LayoutPlan;
export function planLayout<T extends string>(
  input: LayoutInput<NoInfer<T>>,
  registry: LayoutAdapterRegistry<T>,
): LayoutPlan<T>;
export function planLayout(
  input: LayoutInput<string>,
  registry: LayoutAdapterRegistry<string> = layoutAdapterRegistry,
): LayoutPlan<string> {
  return parseLayout(input, registry);
}
