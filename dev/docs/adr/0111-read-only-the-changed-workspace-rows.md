# ADR-0111: Read only the changed workspace rows

**Date:** 2026-12-24

**Status:** Accepted

**Amends:** Item 3 of [ADR-0085](0085-confirm-local-run-activity.md), for single rows.

## Context

Every saved event wakes the workspace list. Each wake read every thread, decoded every row and reread the run history of every unsettled thread. Most wakes follow a change to one thread. The [change journal](0099-derive-the-workspace-cursor-from-the-journal.md) already names the changed threads and projects.

## Decision

Reuse the previous rows and read only the threads that the journal names. Read the full list whenever the journal cannot prove that this is enough.

1. The reader pool keeps one base: the last snapshot with its checkpoint, schema version and size. A request carries the checkpoint and schema version, so either reader can answer it without holding the base.
2. If the reader still holds the current list, the worker answers `Unchanged` and reads no rows. Otherwise it reads the checkpoint, the journal, the changed rows and the pending starts in one read transaction.
3. The worker reads the full list if any of these is true:
   - there is no base, or the epoch or schema version differs
   - trigger coverage is incomplete
   - the journal expired or has a gap
   - a project changed
   - the journal did not advance since the base, for example after a write to a table outside the journal
4. The pool replaces rows in place. A late reply never clears a newer base or replaces one of the same epoch. If a changed thread entered, left or moved in the list, the pool asks for the full list instead of sorting it again.
5. An unchanged row is the same object in the next snapshot. The server keeps one summary for each row object, together with the evidence for its status:
   - `History`: no run owner can change the status. The summary lasts as long as the row. For a run without a local owner that waits for a worker or another thread, the server probes activity and reads the history once more before it keeps the summary.
   - `LocalOwner`: this server owned the run while it read the history. The summary lasts until any local run starts or stops. If that happens while the server reads other rows, it projects these rows once more before it returns the list.
   - No evidence: the status came from an activity probe or a failed read. Every refresh checks it again.

## Invariants

- The merged list equals a full read of the same database state.
- The base follows the 8 MiB limit of the snapshot cache. A larger list has no base.
- Row summaries do not keep rows alive.
- Reusing a complete running list still follows ADR-0085.

## Alternatives considered

- **Keep a base in each worker.** Each reader would hold its own copy and read the same change again.
- **Sort new and moved threads into the list.** SQLite orders text by UTF-8 bytes and JavaScript by UTF-16 units. A full read keeps a single owner for the order.
- **Compare the number of saved threads.** An added thread can offset a removed one, so the count proves nothing about membership.
- **Match summaries by thread ID and revision.** The row object already changes with every journal entry for its thread.

## Consequences

The cost of a refresh follows the number of changed threads instead of the number of saved threads. Copying and comparing the list still grows slowly with its length. Creating, moving or deleting a thread and changing a project still cost a full read. So does a refresh after a write outside the journal while a thread is unsettled.

The journal is the only proof that a row did not change. A client that rewrites the journal and restores the previous epoch by hand can hide a change until that thread changes again or the server restarts.

SQLite does not run delete triggers for a row that conflict replacement removes, unless the connection enables recursive triggers. The server never uses `OR REPLACE` on the journaled tables, but an external client can. A replacement on the primary key leaves an entry for the same key. A replacement on `origin_input` removes a different row, so `threads` and `thread_starts` have triggers that record the other holder of the key before the write. A new unique key on a journaled table needs the same triggers. A database without them has incomplete coverage. The next open by the server rebuilds the journal once with a new epoch, and connected clients then receive one full snapshot.

## References

- [Snapshot reads](../../../packages/agent-loop/src/workspace-snapshot-reads.ts)
- [Row summaries](../../../apps/server/src/workspace-row-summaries.ts)
- [Snapshot read tests](../../../packages/agent-loop/src/workspace-snapshot-reads.test.ts)
- [Projection reuse tests](../../../apps/server/src/workspace-projection-cache.test.ts)
