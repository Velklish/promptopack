# Delivery

The [package guide](../../README.md) shows the default workspace flow. The package root exports the host interfaces, including `createOutputWriter`, `artifactLayout`, directory bindings, MCP and skill policy helpers. The concrete writer, Git marker operations and journal parser stay private.

| Contract | Implementation | Evidence |
|---|---|---|
| Six renderers, shared paths, activation precedence, MCP policy and model effort filtering | `src/layout`, `src/delivery/workspace.ts` | [Workspace delivery](../../test/workspace-delivery.test.mjs) |
| Single-target ownership, immutable snapshots and stale inputs | `src/layout/publication.ts`, `src/layout/artifacts.ts` | [Ownership](../../test/ownership.test.mjs), [writer](../../test/writer.test.mjs), [adapter isolation](../../test/isolation.test.mjs) |
| Journal replay, tracked destinations, foreign Git lines and process exit before commit | `src/delivery` | [Durable layout](../../test/durable-layout.test.mjs) |
| Project and machine commands, account policy, per-agent release, host rollback | `src/hooks` | [Account and project tests](../../test/project-machine-hooks.test.mjs), [participant recovery](../../test/hooks/participant.test.mjs) |
| TOML edits, independent folder trust, user MCP parsing and physical skill copy evidence | `src/trust`, `src/layout/user-scope-mcp.ts` | [Trust tests](../../test/trust.test.mjs) |

`planLayout` and `applyLayout` support host-defined adapters through `createLayoutAdapterRegistry`. For immutable resource storage, pass a plan and a previously verified physical store identity to `prepareLayoutArtifacts`. Call each result's `assertCurrent()` before binding a snapshot. Mutable settings stay in the checkout.

Pass normalized server definitions to `prepareMcp`. The host supplies the CLI prefix, secret prefix, local server policy and any per-reader approvals. Pass client effort labels to `parseModels` or `subagentModels`. Supply module ownership metadata and required skill names through `selection`. The package does not discover modules or choose which providers to trust.

For project hooks, use `projectHookBatch` to select the workspace receipt location. `verifyWorkspaceHookOwnership` reports conflicts and returns a stale-snapshot check for verified results. `machineHooks` accepts modules with only `name` and `machineHooks`. Each entry names `claude-code`, `codex` or `cursor` in `agent`, plus `owner`, `event`, `command` and optional `matcher` and `timeout`. Owners become `module:owner`. Release and restore lists use these names per agent. A host must verify source provenance and permissions under its account lock, including any platform-specific access checks. The runner rechecks authorization before confirmation.

For Claude Code, pass `preferences` in the hook selection to update `.claude/settings.json`. Alongside `enableProjectServers` and `disabledSkills`, `enabledPlugins` maps plugin IDs to booleans and `localMarketplaces` maps nonempty names to absolute directory paths. Each path becomes a directory source in `extraKnownMarketplaces`. Omit `preferences` to keep managed preferences unchanged or pass `{}` to release them. The [version 2 receipt](../../test/adapters/claude/plugin-preferences.test.mjs) tracks individual entries and the maps created by the adapter.

For a [host transaction](../../test/hooks/host-plan.test.mjs), call `prepareWorkspaceHooks(batch, hostPlan)`. The callback receives the physical workspace `root`, the hook state directory `local` and a copy of the planned `changes`. Return only additional `changes`, the external `steps` and a synchronous `checkSource()`. Each step may name only files in the combined plan. Use `snapshot(file)` for the original bytes and `retain` for verified step outputs that should survive publication.

Use absolute physical paths under the workspace or the batch's explicit `accountHome`. On POSIX, the current user must own host files and directories and only that user may have write permission. `applyPreparedWorkspaceHooks` checks the source after the participant stages and again before commit. To recover, pass the same participant and the additional file paths in their original order as `hostPaths` to `recoverWorkspaceHooks`.

When the staging helper prepares multiple hook files together, the journal records the whole batch before the first rename. [Restart tests](../../test/hooks/hook-operation.test.mjs) check that recovery removes every recorded staging directory. See the [publication decision](../adr/adr-002-publication.md) for the crash boundary.
