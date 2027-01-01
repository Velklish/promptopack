# Glossary

Normative terms for promptopack. A definition describes the implementation, is at most 280 characters, and has evidence: a path, identifier, or command. Mark missing evidence `[?]`. The `Retired terms` table is unconditional.

## Terms

| Term | Code | Definition | Evidence |
|---|---|---|---|
| Workspace plan | `prepareWorkspace` | A single-use preview of a complete target selection with staged file changes and a hook decision. | `src/delivery/workspace.ts` |
| Manifest | `Manifest` | Per-target file hashes and MCP key ownership used to detect changes and retire outputs. | `src/delivery/manifest.ts` |
| Participant | `TransactionParticipant` | Host callbacks that prepare, commit or undo source bindings under one operation ID. | `src/delivery/manifest.ts` |
| Receipt | `verifyWorkspaceHookOwnership` | Evidence linking managed callbacks to their owners and recording released owners. | `src/hooks/workspace.ts` |
| Named hook group | `WorkspaceHook.group` | An Antigravity top-level key containing event arrays. It locates an owned callback. Command collisions span all groups for the same event. | `src/layout/adapters/antigravity/hooks.ts`, `src/hooks/hook-plan.ts` |
| Exclude intent | `GitExcludeIntentV1` | A checkout identity, planned Git rules and the precise changes eligible for rollback. | `src/delivery/exclude-intent.ts` |
| Release manifest | `packRelease` | The package metadata shipped to consumers. It retains runtime dependencies, entry points and supported engines and excludes development dependencies and scripts. | `scripts/pack-release.mts`, `test/e2e/release/pack.test.mts` |
| Module manifest | `ModuleManifest` | A source's versioned declaration of resources, activation signals and extension sections. | `src/modules/manifest.ts` |
| Module bundle | `ResolvedModuleBundle` | The selected modules, rules, local and external skills, shared directories and replayable source pins. | `src/modules/bundle.ts` |
| Source lock | `ExternalSourceLockMap` | A map keyed by module name and ref. Each entry pins the repository, commit, physical profile and external skill selections and commits. | `src/modules/external-skills.ts` |
| Snapshot profile | `ModuleSourceLockEntry.profile` | The checkout shape in the store address: `full` for a complete module or `base` for a sparse base tree. | `src/modules/store.ts` |

## Retired terms

| Do not use | Use | Why |
|---|---|---|
| Manifest remainder | Release manifest | The package audit no longer exempts a development dependency. |
