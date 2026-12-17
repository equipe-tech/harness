# ADR-0071: Commit cell values with success

**Date:** 2026-12-16

**Status:** Accepted

## Context

A fresh cell loses intermediate results. A model that needs the same data again must repeat work or send data through the conversation. [ADR-0014](0014-work-through-code-mode.md) left explicit storage for later. Retaining a JavaScript environment would give later cells implicit access to every preceding script and tie a thread to a worker.

## Decision

Keep the isolated workers of [ADR-0020](0020-run-cells-in-quickjs-workers.md). A script can stage a JSON value with `store(key, value)`. It can read a detached copy with `load(key)`. A missing key returns `undefined`.

1. A cell reads its thread's start snapshot and its own writes. Yielding does not publish writes or refresh the snapshot.
2. The thread store reads the snapshot in the transaction that appends `CellStarted`. It merges the final writes with the current values in the transaction that appends a successful `CellEnded`. The last committed write to a key wins. Disjoint writes survive. Reject the entire write set if the merged result exceeds the limits.
3. Never publish staged values on a failed, interrupted or retired cell. Cancellation and completion serialize through the thread writer. Cell storage cannot undo a nested tool's external effects.
4. Use a separate local SQLite row per thread, deleted with the thread history. Do not add the snapshot or the write set to events, telemetry, model messages, delegation or recall.

## Contract

Keys are nonempty Unicode strings up to 256 UTF-8 bytes without NUL. Values are plain JSON data at most 64 levels deep and 256 KiB serialized. The thread holds up to 1,024 keys and 1 MiB of key bytes plus serialized value bytes. A cell has an 8 MiB access budget including a per-access charge. A script can catch invalid input or a limit error without replacing an earlier value.

## Alternatives considered

- **Keep a shared heap.** This weakens isolation, couples concurrency to execution order and does not survive restart.
- **Store values in the event log.** This duplicates potentially large private data on each change and expands reads, projections and recall.

## Consequences

The bounded row is read at cell start and rewritten on a successful change. It survives restarts and compaction, not thread deletion. It is plaintext, not a secret store. Scripts, nested arguments, printed output and final expressions still follow the normal history rules. Cells that depend on another cell's writes must wait for its successful completion.

## References

- [Worker bridge](../../../packages/agent-loop/src/cell-worker.ts)
- [Cell persistence](../../../packages/agent-loop/src/cell-persistence.ts)
- [Lifecycle and concurrency tests](../../../packages/agent-loop/src/cell-persistence.test.ts)
