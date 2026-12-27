# PP-3 · Include host changes in a workspace hook transaction

- **Scope:** [Delivery](../../reference/delivery.md)
- **Created:** 2026-12-28
- **Dependencies:** none
- **Cost:** Package exports, hook planning and journal checks, public contract tests.

## Context

Hosts need to stage their own files and verify external commands under the same decision as workspace hooks.

## Outcome criteria

- Hosts can import the selected layout and skill helpers from the package root.
- Source or participant refusal restores hook and host files together. Unsafe paths block publication.

## Work to do

- Include declared host targets and verified steps in the prepared transaction and its recovery scope.

## Out of scope

- Host-specific policy, commands and runtime dependencies.

## Verification

- Run `npm run typecheck`, `node --test test/hooks/host-plan.test.mjs` and `npx --no-install backslop gates`.
