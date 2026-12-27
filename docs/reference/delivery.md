# Delivery

The [package guide](../../README.md) shows the default workspace flow. The package root exports the host interfaces. The writer, temporary paths, Git marker operations, copy receipts and journal readers are private.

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

When the staging helper prepares multiple hook files together, the journal records the whole batch before the first rename. [Restart tests](../../test/hooks/hook-operation.test.mjs) check that recovery removes every recorded staging directory. See the [publication decision](../adr/adr-002-publication.md) for the crash boundary.
