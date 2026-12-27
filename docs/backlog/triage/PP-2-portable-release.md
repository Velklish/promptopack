# PP-2 · Exercise portable publication on Linux and normalize release archives

- **Scope:** [Delivery](../../reference/delivery.md) and [release checks](../../reference/release.md)
- **Created:** 2026-12-28
- **Dependencies:** none
- **Cost:** One journal change, three platform fixtures, one volume fixture and one shared packer.

## Context

Linux selected native publication in portable tests and left an unrecorded staging directory after a restart. Different system deflaters can also produce different checksums for the same npm tar stream.

## Outcome criteria

- Linux exercises the portable paths and recovers every directory in a staged batch.
- Identical tar streams produce identical release bytes without changing the runtime lock.

## Work to do

- Select the tested platform explicitly and checkpoint the helper batch before publication.
- Use the same gzip encoder for package audits and releases.

## Out of scope

- Changes to the public API, runtime dependencies or release channels.

## Verification

- Run `npx --no-install backslop gates` and compare the reported archive integrity on macOS and Linux.
