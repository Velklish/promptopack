# ADR-002: One publication decision per workspace

**Status:** Accepted

## Context

A workspace can contain both generated resources and command hooks. A process can exit after the host updates its bindings but before the last receipt is durable. A file hash alone cannot tell recovery whether the host and hooks agreed to publish.

## Decision

Serialize workspace writers. Record the layout, manifest and optional Git intent under the same operation ID as the host. When project hooks participate, the hook journal owns the decision. For an independent layout, mark the layout journal committed only after the host callback and final file checks succeed. Keep the host callback contract independent of any particular store.

## Consequences

Recovery rolls back an undecided independent operation even if all files were staged. A hook-backed operation needs its hook decision or verified reconciliation evidence. Hosts must support repeating rollback. Recovery refuses a replaced root, an unexpected postimage or a different checkout. See the [transaction tests](../../test/durable-layout.test.mjs).
