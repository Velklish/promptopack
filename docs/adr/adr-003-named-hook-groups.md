# ADR-003: Separate named hook ownership from command collisions

**Status:** Accepted
**Date:** 2026-12-28

## Context

Antigravity stores event arrays under named top-level groups. A manual command in a different group can already run for the same event. Users can also add groups and fields to a document created by the package.

## Options

Scoping both checks to a group permits duplicate invocations. Ignoring groups for both lets a relocated callback stand in for the original. Tracking array positions makes unrelated edits invalidate cleanup.

## Decision

Compare the event and command across all groups when checking collisions. Require the exact group, event and callback when proving ownership. Store the group in the version 2 entry shell and record created containers by name for this format. Keep the existing document digest check for file deletion.

## Consequences

A host can detect a manual installation without adopting it. A moved callback requires an explicit decision. Removing a verified entry can still prune its empty event and group after an unrelated edit. Other formats retain their existing receipt representation. See the [migration contract](../reference/delivery.md#antigravity-command-hooks).
