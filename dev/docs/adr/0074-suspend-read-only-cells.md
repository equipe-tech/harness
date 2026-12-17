# ADR-0074: Suspend read-only cells

**Date:** 2026-12-16

**Status:** Accepted

## Context

A live yield leaves a worker running. The read recovery path in [ADR-0072](0072-recover-reads-without-repeating-effects.md) can process existing results with a new script but cannot reconstruct local variables. A script that has finished reading can release its worker while the model decides whether it needs more computation.

## Decision

Offer a single explicit checkpoint to a restricted script. Do not change live cells or automatically run a continuation.

1. An `exec` first line of `// @exec: {"durable":true}` enables sequential `read`, `files` and `search` calls, `text` and one `await suspend()`. No storage, other work tools, images, live yields or catalog queries. Both phases use a fixed WASI clock, UTC and deterministic random input. Neither time nor randomness represents the host.
2. The guest hands control to the barrier when it awaits the suspension, not when it creates the awaitable. An ignored `suspend()` followed by an unrelated pending promise cannot create a checkpoint. Require an idle script at the barrier with no outstanding call. Close the worker using [ADR-0020](0020-run-cells-in-quickjs-workers.md). Complete this phase in the existing writer transaction. An optional SHA-256 digest in `CellEnded.checkpoint` binds the checkpoint protocol version, WebAssembly bytes, prelude, script, exposed names and ordered call IDs, lines, names, JSON arguments and successful string results. Call IDs here are the worker's ordinals. Keep source and results in their existing events. Do not save a VM heap.
3. Only `wait({cell_id, resume:true})` requests continuation in the same thread and run. Reject termination or replacement source in this request. Read the thread journal again when the tool runs. A previously yielded cell can reach the barrier after the model request opens. Require a unique original exec, a completed checkpoint and sequential, complete receipts. Reconstruct the original program in a fresh historical cell with no live dispatch. Suppress prefix text. Check the trace and receipt count before resolving the barrier. A changed source, incompatible runtime or mismatched read fails without entering the continuation.
4. The suffix can compute and print, not start another live call or suspend again. A timeout yields the new historical cell ID. Each explicit resume from the original checkpoint computes a fresh result over the same historical data. A crash during capture does not grant a continuation. Loss of a completed phase's output does not invalidate its committed checkpoint.

## Alternatives considered

- Holding a worker keeps the in-memory execution but consumes a scarce slot and does not survive restart.
- Restoring a VM snapshot can preserve in-flight host handles without proving whether their effects occurred.
- Resuming with live dispatch would require an independent reconciliation protocol for uncertain operations.

## Consequences

Reconstruction costs another bounded prefix execution. This supports a deliberate pause between reading and computing, not arbitrary process recovery, parallel read races or unattended execution. A digest detects divergence, not malicious modification of the trusted database. Changing the checkpoint semantics requires changing the protocol version.

## References

- [Worker suspension](../../../packages/agent-loop/src/cell-suspension.ts)
- [Receipt validation](../../../packages/agent-loop/src/cell-recovery.ts)
- [Restart and divergence proof](../../../packages/agent-loop/src/cell-checkpoint.test.ts)
