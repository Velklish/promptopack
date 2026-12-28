# PP-6 · Sanitize release manifests and run native TypeScript tests

- **Scope:** [Release checks](../../reference/release.md)
- **Created:** 2026-12-29
- **Dependencies:** none
- **Cost:** Seven release scripts, 46 test and support modules, bundled rules, release metadata and references.

## Context

Consumers received development metadata. Scripts and tests lacked strict type checks, and bundled rules imposed personal preferences.

## Outcome criteria

- Ship version 0.3.0 with a runtime-only manifest and a byte-identical production lock.
- Run the four test layers and scripts as native TypeScript on Node.js 26.
- Keep bundled workspace rules independent of personal preferences.

## Work to do

- Stage release inputs, remove the audit exception and verify the packed bytes.
- Migrate tests, enforce suite structure and update release checks and links.

## Out of scope

- Runtime API changes and publication.

## Verification

- Run `npx --no-install backslop gates`, including [archive checks](../../../test/e2e/release/pack.test.mts) and `npm run test:mutations`.
