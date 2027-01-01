# Delivery

The [package guide](../../README.md) shows the default workspace flow. The package root exports the host interfaces, including `createOutputWriter`, `artifactLayout`, directory bindings, MCP and skill policy helpers. The concrete writer, Git marker operations and journal parser stay private.

| Contract | Implementation | Evidence |
|---|---|---|
| Module selection, host policy, commit locks, project bindings and rollback | `src/modules`, [module decision](../adr/adr-005-module-engine-and-host-policy.md) | [Selection](../../test/modules/contract/selection.test.mts), [sources](../../test/modules/integration/sources.test.mts), [installation](../../test/modules/integration/project.test.mts) |
| Six renderers, shared paths, activation precedence, MCP policy and model effort filtering | `src/layout`, `src/delivery/workspace.ts` | [Workspace delivery](../../test/integration/workspace/workspace-delivery.test.mts) |
| Single-target ownership, immutable snapshots and stale inputs | `src/layout/publication.ts`, `src/layout/artifacts.ts` | [Ownership](../../test/integration/layout/ownership.test.mts), [writer](../../test/integration/layout/writer.test.mts), [adapter isolation](../../test/e2e/layout/isolation.test.mts) |
| Journal replay, tracked destinations, foreign Git lines and process exit before commit | `src/delivery` | [Durable layout](../../test/integration/workspace/durable-layout.test.mts) |
| Project and machine commands, account policy, per-agent release, host rollback | `src/hooks` | [Account and project tests](../../test/e2e/workspace/project-machine-hooks.test.mts), [participant recovery](../../test/integration/hooks/participant.test.mts) |
| TOML edits, independent folder trust, user MCP parsing and physical skill copy evidence | `src/trust`, `src/layout/user-scope-mcp.ts` | [Trust tests](../../test/integration/workspace/trust.test.mts) |

`planLayout` and `applyLayout` support host-defined adapters through `createLayoutAdapterRegistry`. For immutable resource storage, pass a plan and a previously verified physical store identity to `prepareLayoutArtifacts`. Call each result's `assertCurrent()` before binding a snapshot. Mutable settings stay in the checkout.

For remote module sources, each store profile indexes verified snapshots in `refs/<sha256(ref)>.json`. This lets older readers find a cached checkout by ref. Offline replay uses the locked commit and preserves existing ref pointers.

Before publishing a checkout, the store removes group and other write permissions from files and directories, including Git metadata. It skips symbolic links. On reuse, the store rejects unsafe permissions instead of repairing them. A tracked link outside the selection is valid only if its target bytes match the commit. Links in `.git`, module manifests, selected rules and selected skill trees are rejected.

Pass normalized server definitions to `prepareMcp`. The host supplies the CLI prefix, secret prefix, local server policy and any per-reader approvals. Pass client effort labels to `parseModels` or `subagentModels`. Supply module ownership metadata and required skill names through `selection` when preparing a workspace directly. For project declarations, `installProject` resolves modules and supplies their activation metadata. The host chooses which providers to trust.

For project hooks, use `projectHookBatch` to select the workspace receipt location. `verifyWorkspaceHookOwnership` reports conflicts and returns a stale-snapshot check for verified results. `machineHooks` accepts modules with only `name` and `machineHooks`. Each entry names `claude-code`, `codex` or `cursor` in `agent`, plus `owner`, `event`, `command` and optional `matcher` and `timeout`. Owners become `module:owner`. Release and restore lists use these names per agent. A host must verify source provenance and permissions under its account lock, including any platform-specific access checks. The runner rechecks authorization before confirmation.

For Claude Code, pass `preferences` in the hook selection to update `.claude/settings.json`. Alongside `enableProjectServers` and `disabledSkills`, `enabledPlugins` maps plugin IDs to booleans and `localMarketplaces` maps nonempty names to absolute directory paths. Each path becomes a directory source in `extraKnownMarketplaces`. Omit `preferences` to keep managed preferences unchanged or pass `{}` to release them. The [version 2 receipt](../../test/integration/claude/plugin-preferences.test.mts) tracks individual entries and the maps created by the adapter.

For a [host transaction](../../test/integration/hooks/host-plan.test.mts), call `prepareWorkspaceHooks(batch, hostPlan)`. The callback receives the physical workspace `root`, the hook state directory `local` and a copy of the planned `changes`. Return only additional `changes`, the external `steps` and a synchronous `checkSource()`. Each step may name only files in the combined plan. Use `snapshot(file)` for the original bytes and `retain` for verified step outputs that should survive publication.

Use absolute physical paths under the workspace or the batch's explicit `accountHome`. On POSIX, the current user must own host files and directories and only that user may have write permission. `applyPreparedWorkspaceHooks` checks the source after the participant stages and again before commit. To recover, pass the same participant and the additional file paths in their original order as `hostPaths` to `recoverWorkspaceHooks`.

When the staging helper prepares multiple hook files together, the journal records the whole batch before the first rename. [Restart tests](../../test/integration/hooks/hook-operation.test.mts) check that recovery removes every recorded staging directory. See the [publication decision](../adr/adr-002-publication.md) for the crash boundary.

## Antigravity command hooks

Use `target: 'antigravity'` with the workspace hook API and CLI, or pass `hooks: { antigravity: [...] }` to `prepareWorkspace`. Each `WorkspaceHook` needs a unique `owner`, an `event` and a `command`. Optional `timeout` is a positive safe integer. Optional `group` defaults to `promptopack`. Use a nonempty string without outer whitespace, control characters, `prototype` or any property name on `Object.prototype`. Other targets reject `group`. Antigravity rejects `matcher` and `preferences`. Machine hook targets are unchanged.

For the default group, the native file `.agents/hooks.json` looks like this.

```json
{
  "promptopack": {
    "SessionStart": [
      { "type": "command", "command": "node start.js", "timeout": 10 }
    ]
  }
}
```

The client handles invocation and stdout. With `gitExclude: true`, the workspace manages `pack.antigravity.hooks` for `/.agents/hooks.json`. Omit the target to leave it untouched. Pass `antigravity: []` or disable the single selection to retire managed callbacks. A standalone hook call does not manage Git rules.

### Receipt and removal

`projectHookBatch` selects `stateLocation: 'agents'` and stores `.agents/promptopack/hooks/antigravity/ownership.json`. Direct selections default to `.promptopack/hooks/antigravity/ownership.json`. Use the same location for inspection, verification and recovery.

The version 2 receipt has `target`, `createdDocument`, `entries`, `released` and `structure` alongside `version`. Each entry records `{ owner, event, shell: { group }, callback }`. Ownership requires exactly one match for the full callback in that group and event. A move or edit outside the API fails verification with `missing-callback`. Two exact matches there give `ambiguous-callback`. Changing the desired group for a verified owner moves its callback.

`structure.containers[group].created` records group creation and `events` lists created arrays. Removing a verified callback prunes only those containers when empty, even after unrelated edits. Foreign groups, fields and sibling callbacks survive. File deletion also requires `createdDocument: true`, a matching `structure.digest` (SHA-256 of the original bytes for this operation), no remaining or released owners and a final `{}`. An empty receipt can remain after removal. Invalid documents, duplicate keys and unsafe numbers block publication.

### Migrating a host

1. Pass the complete desired selection as `wanted: { enabled: true, hooks }` to `verifyWorkspaceHookOwnership`. With a receipt, check `owners` and `released`. `equivalent` confirms the selection, `mismatch` requires a change, and `released` means a requested owner was explicitly released. Without `wanted`, `verified` checks the recorded callbacks alone. Call `assertCurrent()` before relying on a successful snapshot.
2. With `missing-receipt`, `inspectWorkspaceHookOwnership` returns `null`. The file can still contain manual commands. Preview with `planWorkspaceHooks` before applying. For a unique desired owner and command, a matching event and command in any group, even with a different timeout, throws `WorkspaceHookVerificationError` with code `callback-collision`. With a receipt, verification reports `{ status: 'conflict', code: 'callback-collision' }`. Duplicate desired owners or event-command pairs also collide. Keep manual callbacks outside the selection and preserve the other wanted owners. Stop on drift or other conflicts.
3. Only for a previously managed callback with independent proof, supply `legacy: { documentSha256, hooks }` on the first selection. Use the SHA-256 of the exact native file and the previous definitions including their group. The snapshot must match and each callback must be unique. This imports callback ownership without claiming pre-existing containers. Never use `legacy` or `restore` to resolve a manual collision automatically.

[Adapter tests](../../test/integration/antigravity/hooks.test.mts) exercise this contract and the [named group decision](../adr/adr-003-named-hook-groups.md). Interrupted operations use the same recovery protocol with evidence for `document` and `ownership`.
