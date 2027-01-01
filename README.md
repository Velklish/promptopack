# promptopack

Render skills, rules, subagents and MCP servers for Claude Code, Codex, Cursor, OpenCode, Antigravity and Grok Build. Preview a change, publish it once, and recover an interrupted update without adopting someone else's edits.

## Install

Use Node.js 26 or newer. Download the package, `production-lock.json` and `SHA256SUMS` from the same [GitHub release](https://github.com/Velklish/promptopack/releases). From the directory containing those files, verify the checksums and install the archive. For example:

```sh
shasum -a 256 -c SHA256SUMS
npm install --ignore-scripts ./promptopack-0.4.0-rc.1.tgz
```

The release manifest omits development dependencies and lifecycle commands. The archive includes compiled ESM, TypeScript declarations, the CLI and the bundled rules and question skill. npm fetches the two runtime dependencies, `yaml` and `smol-toml`.

## Install project modules

Declare the sources in the project's `AGENTS.md`:

```md
## Required modules

| Module | Version | Source |
|---|---|---|
| review | v1.2.0 | https://example.org/tools/review.git |
```

Use Git and Node.js 26 to resolve the sources and preview the native files. Replace the example origin with the one that hosts your modules.

```js
import { installProject } from 'promptopack';

const options = {
  checkoutDir: process.cwd(),
  harnesses: ['codex'],
  policy: { allowedRepoOrigins: ['https://example.org/'] },
};
const preview = await installProject({ ...options, dryRun: true });
console.log(preview.writes, preview.removes);
await installProject({ ...options, externalLock: preview.externalLock });
```

The preview may populate `~/.agents/store` but does not publish to the checkout. By default the installer binds each source under `.agents/modules` and manages Git exclusions in Git checkouts. Set `bindingMode: 'copy'` to publish only native files, or `excludeMode: 'none'` to skip Git exclusions.

A declaration takes precedence over workspace defaults. Without a table, `workspaceRoot` and `matchBySignals: true` select at most one enabled module using declared tags, marker files, detected tags and repository groups, in that order. Groups restrict tag matches; ties follow workspace order. Inside the workspace, only checkouts under `repos/` participate. Outside it, the installer derives the group path from the checkout's Git origin and skips missing, invalid or disallowed origins.

For bundles without delivery, pass `[{ name, repo, ref }]` to `resolveModuleBundle`. Use a release tag or full commit SHA. Save the returned `externalLock` as JSON and pass it back with `requireLockedExternalSkills: true` to verify module tags and reuse exact commits, including external branches. `offlineLocked: true` requires a warm store and skips the tag check. For development, `localOverrides.modules` maps names to absolute directories and `localOverrides.externalSkills` maps repository URLs ending in `.git` to absolute directories. Overrides cannot be combined with a lock or used with `CI=true`.

## Deliver a workspace

Run this example in a disposable project. The target list describes the complete desired layout: dropping a target retires its managed outputs.

```js
import { prepareWorkspace } from 'promptopack';

const plan = await prepareWorkspace({
  root: process.cwd(),
  targets: ['codex', 'claude'],
  skills: [],
  rules: [],
  subagents: [{ name: 'reader', description: 'Read files', prompt: 'Summarize the selected files.' }],
  servers: [{ name: 'docs', definition: { url: 'https://example.org/mcp' } }],
  policy: { cli: 'demo' },
});

console.log(plan.writes, plan.removes, plan.diagnostics);
await plan.apply();
```

`prepareWorkspace` reads sources and destination state. `apply()` checks the snapshots again and writes `.agents/manifest.json`. The example names the Codex server `demo-docs` and the shared Claude server `docs`. `gitExclude: true` also manages marked rules in the checkout's Git exclude file and refuses tracked destinations.

| Target | Skill directory | Server settings | Command hooks |
|---|---|---|---|
| `claude` | `.claude/skills` | `.mcp.json` | `.claude/settings.json` |
| `codex` | `.codex/skills` | `.codex/config.toml` | `.codex/hooks.json` |
| `cursor` | `.cursor/skills` | `.cursor/mcp.json` | `.cursor/hooks.json` |
| `opencode` | `.opencode/skills` | `opencode.json` | — |
| `antigravity` | `.agents/skills` | `.agents/mcp_config.json` | `.agents/hooks.json` |
| `grok` | `.cursor/skills` | `.cursor/mcp.json` | Cursor entries when enabled |

Grok and Cursor share ownership of the same workspace files. Their server definitions must agree. Folder trust is separate: `startupDiagnostics` reads settings; `grantCodexTrust` and `grantGrokTrust` are explicit operations.

Provide `selection.requiredSkills` as a set. Optional `choices` map names to `auto`, `explicit-only` or `name-only`. A source restriction takes precedence over a local choice. `env` supplies substitutions for `${NAME}` values. Personal servers and references to `MCP_SECRET_` variables stay out of shared settings by default. `policy.approve` can reject a server for a particular reader.

## Hooks and recovery

To include project hooks, pass a `hooks` map such as `{ claude: [{ owner: 'demo', event: 'SessionStart', command: 'node start.js' }] }`. An empty list retires callbacks for that target; omitting the target leaves its hooks alone. `machineHooks` takes the complete account module list and a host policy with `withLock` and `authorize`. Supply the same input and policy to `recoverMachineHooks` after an interruption.

Hosts can pass a transaction participant to `plan.apply(host)`. Its `prepare(id)`, `commit(id)` and `rollback(id)` share one operation ID. Keep rollback idempotent and available until publication completes. After an interruption use `inspectRecovery(root)` and `await recoverWorkspace(root, host)`. A conflicting edit stops recovery and preserves the journal for inspection.

### Antigravity command hooks

Pass the complete selection to the workspace API or use the hook API directly.

```js
import { applyWorkspaceHooks, planWorkspaceHooks, projectHookBatch } from 'promptopack';

const batch = projectHookBatch(process.cwd(), {
  antigravity: [{ owner: 'demo', group: 'tools', event: 'SessionStart', command: 'node start.js', timeout: 10 }],
});
if (planWorkspaceHooks(batch).changed) applyWorkspaceHooks(batch);
```

This writes a command under `tools.SessionStart` in `.agents/hooks.json`. Omitting `group` selects `promptopack`. Only Antigravity accepts `group`, and it rejects `matcher` and `preferences`. The client runs the command and interprets its output.

For migration, use `verifyWorkspaceHookOwnership({ root, target: 'antigravity', stateLocation: 'agents', wanted: { enabled: true, hooks } })`. An `equivalent` result confirms the selection. Check `owners` and `released` before changing it. With `missing-receipt`, preview the selection using `planWorkspaceHooks`. An existing manual command for the same event in **any** group raises `WorkspaceHookVerificationError` with code `callback-collision`. Leave that callback out of the managed selection. A collision alone never proves ownership. The source tree documents receipt fields and legacy migration in `docs/reference/delivery.md`.

## Single-target CLI

`promptopack plan --config layout.json` previews one `LayoutInput` with an absolute `root`, one `target` and arrays for `skills`, `rules`, `subagents` and `servers`. Use `promptopack apply --config layout.json --state /path/outside/project/state.json` with a separate, trusted ownership file. The CLI's `hooks-plan`, `hooks-apply`, `hooks-inspect`, `hooks-recover` and `hooks-migrate` commands take a hook selection or batch via `--config`. Run `promptopack --help` for flags.

## Build from source

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck
npm test
```

See the [MIT license](LICENSE).
