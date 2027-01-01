/// <reference types="node" preserve="true" />
export { loadManifest, type Manifest, type TransactionParticipant } from './delivery/manifest.js';
export { parseDeclaration } from './delivery/markdown.js';
export {
  applyWorkspace,
  inspectRecovery,
  prepareWorkspace,
  recoverWorkspace,
  type WorkspaceInput,
} from './delivery/workspace.js';
export { snapshot, type ExternalHookChange, type TargetChange } from './hooks/hook-journal.js';
export type { WorkspaceParticipant } from './hooks/hook-operation.js';
export {
  machineHooks,
  recoverMachineHooks,
  type MachineHook,
  type MachineHooksTrustPolicy,
  type MachineInput,
  type MachineModule,
} from './hooks/machine.js';
export type {
  WorkspaceHookDiagnostic,
  WorkspaceHookStateLocation,
  WorkspaceHookStateScope,
  WorkspacePreferences,
} from './hooks/options.js';
export { workspaceHookOutcome, type HookOutcome } from './hooks/outcome.js';
export {
  WorkspaceHookVerificationError,
  type WorkspaceHookConflictCode,
  type WorkspaceHookVerification,
} from './hooks/verification.js';
export {
  applyPreparedWorkspaceHooks,
  applyWorkspaceHooks,
  inspectWorkspaceHookOperation,
  inspectWorkspaceHookOwnership,
  migrateWorkspaceHookState,
  planWorkspaceHooks,
  prepareWorkspaceHooks,
  projectHookBatch,
  type ProjectHooks,
  recoverWorkspaceHooks,
  verifyWorkspaceHookOwnership,
  type WorkspaceHookVerificationInput,
} from './hooks/workspace.js';
export type {
  PendingWorkspaceHooks,
  PreparedWorkspaceHookResult,
  PreparedWorkspaceHooks,
  WorkspaceHook,
  WorkspaceHookBatch,
  WorkspaceHookBatchScope,
  WorkspaceHookEvidence,
  WorkspaceHookInput,
  WorkspaceHookReconciliation,
  WorkspaceHookReconciliationEvidence,
  WorkspaceHookResolution,
  WorkspaceHookResult,
  WorkspaceHookScope,
  WorkspaceHookStateMigration,
} from './hooks/workspace.js';
export type {
  LayoutAdapterDescriptor,
  LayoutAdapterRegistration,
  LayoutAdapterRegistry,
  LayoutAdapterRenderer,
  LayoutAgentResetAddress,
  LayoutTarget,
  McpContext,
  McpDocument,
  McpRendering,
} from './layout/adapter.js';
export {
  artifactGroup,
  artifactLayout,
  prepareLayoutArtifacts,
  type ArtifactLayout,
  type LayoutArtifactIdentity,
  type LayoutArtifactStore,
  type LayoutArtifactStoreIdentity,
  type LayoutArtifactVerification,
} from './layout/artifacts.js';
export {
  directoryLink,
  isInside,
  removeTemporarySnapshot,
  sealSnapshot,
  switchDirectoryBinding,
} from './layout/fs.js';
export { harnesses, startupDiagnostics, type HarnessDescriptor } from './layout/harnesses.js';
export {
  collectServers,
  readServerMap,
  sameServerConfig,
  substituteValues,
  writeToolKey,
  writeToolRecord,
} from './layout/mcp.js';
export {
  LayoutConflictError,
  LayoutMcpError,
  applyLayout,
  parseLayout,
  planLayout,
  readLayoutState,
} from './layout/plan.js';
export type {
  LayoutApplyOptions,
  LayoutChangeSet,
  LayoutDiagnostic,
  LayoutFile,
  LayoutInput,
  LayoutMcpKeyAddress,
  LayoutMcpPolicy,
  LayoutNotice,
  LayoutPlan,
  LayoutResource,
  LayoutResult,
  LayoutRule,
  LayoutState,
} from './layout/plan.js';
export {
  planProjectMcp,
  prepareMcp,
  prepareSharedMcpPlan,
  type McpPolicy,
  type NormalizedMcpInput,
} from './layout/prepared-mcp.js';
export { createLayoutAdapterRegistry, layoutAdapterRegistry } from './layout/registry.js';
export { bundledAssets } from './layout/resources.js';
export {
  SharedMcpLayoutError,
  planSharedMcpLayout,
  readSharedMcpState,
  stageSharedMcpLayout,
} from './layout/shared-mcp.js';
export type {
  SharedMcpChangeSet,
  SharedMcpDiagnostic,
  SharedMcpLayoutInput,
  SharedMcpLayoutPlan,
  SharedMcpPrevious,
  SharedMcpState,
} from './layout/shared-mcp.js';
export {
  NAME_ONLY_PLACEHOLDER,
  SKILL_HINT_MAX_CHARS,
  activationOwners,
  isSkillHint,
  metadataPolicy,
  renderedSkillFiles,
  resolveActivation,
  sourceAutoOnly,
  sourceExplicit,
  type Activation,
  type ActivationLock,
  type SkillPolicy,
  type SkillSelection,
} from './layout/skill-activation.js';
export { skillTree } from './layout/skill-tree.js';
export { SHARED_DIR, collectSharedDirs, collectSkills, parseFrontmatter } from './layout/skills.js';
export type { Skill, SkillConflict, SkillSource } from './layout/skills.js';
export { parseModels, subagentModels, type EffortLevels } from './layout/subagent-models.js';
export { collectSubagents, parseAgentYaml } from './layout/subagents.js';
export type { AgentDefinition, AgentSource } from './layout/subagents.js';
export {
  canAppendCodexMcpTable,
  parseCodexMcpConfig,
  readCodexUserMcp,
  readJsonUserMcp,
} from './layout/user-scope-mcp.js';
export {
  copyEntries,
  createOutputWriter,
  type Artifacts as OutputArtifacts,
  type CopyEntry,
  type OutputMutations,
  type OutputWriter,
  type Staged as StagedOutput,
  type WriterMessages,
} from './layout/writer.js';
export { grantCodexTrust, grantGrokTrust, type TrustOutcome } from './trust/codex.js';
export { grokHome } from './trust/grok.js';
export {
  resolveModuleBundle,
  type BundleLocalOverrides,
  type ModuleBundleRequest,
  type ResolveModuleBundleOptions,
  type ResolvedModule,
  type ResolvedModuleBundle,
} from './modules/bundle.js';
export {
  installProject,
  type InstallProjectOptions,
  type InstallProjectResult,
} from './modules/project-install.js';
export {
  readModuleDeclaration,
  renderModuleDeclaration,
  type ModuleDeclaration,
} from './modules/declaration-table.js';
export {
  readBaseSelection,
  readModuleSelection,
  writeModuleSelection,
  type BaseSelection,
} from './modules/selection.js';
export { ModuleSelectionError, type WorkspaceModuleEntry } from './modules/workspace-modules.js';
export type { DeclarationHeadingSpec, ModuleHostPolicy, ModuleManifest } from './modules/manifest.js';
export type {
  ExternalSkillSource,
  ExternalSkillLockEntry,
  ModuleSourceLockEntry,
  ExternalSourceLockMap,
  ResolvedExternalSkillEntry,
} from './modules/external-skills.js';
export {
  validateModuleSections,
  type ModuleSectionValidator,
  type ModuleValidationContext,
  type ModuleValidationIssue,
} from './modules/section-validator.js';
