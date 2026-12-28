# ADR-004: Stage a runtime-only release manifest and run TypeScript directly

**Status:** Accepted
**Date:** 2026-12-29

## Context

The source manifest includes local tooling and commands. Packing it directly exposed development metadata and required an exception in the public audit. The JavaScript tests and scripts also ran outside strict type checking.

## Decision

Run npm pack in a fresh directory with the release files and a copy of the manifest stripped of `devDependencies` and `scripts`. Keep npm's tar ordering, normalize gzip and copy the production lock byte for byte. Audit all packed manifests without exceptions.

Use Node.js 26 to execute erasable TypeScript in `.mts` files. The [test configuration](../../tsconfig.test.json) checks scripts and tests without emitting files. Tests still exercise the built JavaScript and declarations.

## Consequences

The [release checks](../reference/release.md) require a build before testing. Packaging needs temporary disk space and leaves the checkout manifest unchanged.
