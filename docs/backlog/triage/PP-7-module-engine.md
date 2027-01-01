# PP-7 · Resolve pinned module bundles and install project layouts

- **Scope:** [Module engine and host policy](../../adr/adr-005-module-engine-and-host-policy.md)
- **Created:** 2027-01-01
- **Dependencies:** none
- **Cost:** Nine source modules, delivery integration, contract tests and release checks.

## Context

Project installs and bundle consumers need the same selection, validation and source identity rules.

## Outcome criteria

- Replay pinned modules and external skills without resolving moving branches.
- Keep full and sparse snapshots separate. Reject unsafe trees and changed tags.
- Install the declared project versions or one signal match, preserving edits and Git status.

## Work to do

- Add host policy, selection, validation, source resolution and transactional project delivery.

## Out of scope

- Host commands, publishing and account configuration.

## Verification

- Run `npx --no-install backslop gates` including `test/modules/`, then audit the release archive.
