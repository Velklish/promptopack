# PP-4 · Manage Claude plugin flags and local marketplaces

- **Scope:** [Delivery](../../reference/delivery.md)
- **Created:** 2026-12-28
- **Dependencies:** none
- **Cost:** Two preference fields, their validation and public contract tests.

## Context

Hosts need to set plugin flags and directory sources and retire entries recorded by earlier versions.

## Outcome criteria

- Write both maps to `.claude/settings.json` and preserve foreign entries.
- Accept version 2 receipts and remove empty maps only with proof of creation.

## Work to do

- Validate both maps and project them through the existing preference ownership rules.

## Out of scope

- Installing plugins or managing their caches.

## Verification

- Run `node --test test/adapters/claude/plugin-preferences.test.mjs` and `npx --no-install backslop gates`.
