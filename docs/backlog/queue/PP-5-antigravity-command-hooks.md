# PP-5 · Support Antigravity command hooks in named groups

- **Order:** 10
- **Scope:** [Delivery](../../reference/delivery.md)
- **Created:** 2026-12-28
- **Dependencies:** none
- **Cost:** One adapter, shared planning and receipt logic, CLI, contract tests and documentation.

## Context

Antigravity reads event arrays under named groups in `.agents/hooks.json`. A host must distinguish managed callbacks from manual commands even when another group contains the command.

## Outcome criteria

- Install and retire commands in default and custom groups without adopting manual commands.
- Preserve foreign data and prune only owned containers, including after unrelated edits.
- Verify ownership and recover interrupted transactions with the existing workspace API.

## Work to do

- Register the format, validate selections, track named containers and document the version 2 receipt.
- Exercise the CLI, project excludes, collision checks, recovery and mutation probes.

## Out of scope

- Running commands, interpreting their output, account hooks and publishing packages.

## Verification

- Run `node --test test/adapters/antigravity/hooks.test.mjs` and `npx --no-install backslop gates`.
