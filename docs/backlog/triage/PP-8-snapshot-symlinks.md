# PP-8 · Verify tracked links without following them in module snapshots

- **Scope:** [Module snapshot verification](../../reference/delivery.md)
- **Created:** 2027-01-01
- **Dependencies:** none
- **Cost:** One store implementation, integration tests, documentation and patch version metadata.

## Context

An unrelated tracked link or a permissive creation mask prevented a clean module checkout from passing verification.

## Outcome criteria

- Accept unselected Git links and detect target changes without following links.
- Reject links in Git metadata, selected skills, rules and manifests.
- Publish under a permissive creation mask without making cached trees writable by other users.

## Work to do

- Verify link blobs and restrict permissions on fresh staging trees before publication.

## Out of scope

- Repairing modified snapshots or dereferencing links during delivery.

## Verification

- Run `node --test test/modules/integration/sources.test.mts` after building, then `npx --no-install backslop gates`.
