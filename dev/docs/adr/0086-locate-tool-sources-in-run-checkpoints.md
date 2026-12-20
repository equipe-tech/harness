# ADR-0086: Locate tool sources in run checkpoints

**Date:** 2026-12-20

**Status:** Accepted

**Extends:** [ADR-0081](0081-checkpoint-the-run-history-index.md).

## Context

A tool result can depend on an earlier call, its cell and a nested recall. A later run can collect the cell through `wait`. The [recall projection](../../../packages/agent-loop/src/recall-records.ts) needs these relationships to include arguments and suppress echoes of recall. After a restart, reading the whole thread for one result brings earlier exchanges back into memory.

## Decision

Record candidate source positions when reducing a history. Fetch the events from SQLite when the model opens a tool result by sequence.

1. The [reducer](../../../packages/agent-loop/src/run-history.ts) records discarded tool items, cell starts, nested call starts and outer results. It covers both settled exchanges and collected cell journals.
2. Each [group](../../../packages/agent-loop/src/archived-tool-sources.ts) contains three unsigned 32-bit words in the checkpoint's byte order. They hold the run's xxHash32 fingerprint, a starting sequence and a mask of up to 32 positions. Nested recall starts use the shared key zero so a wait in a different run can find them. A fingerprint collision selects additional candidates. The projection checks the actual call and cell IDs.
3. The [reader](../../../packages/agent-loop/src/saved-thread-log.ts) combines these positions with sources still in the retained view. It reads the selected events and the later tail in one statement that checks the schema and revision. It verifies the requested result, run and covered row count before applying the regular projection.
4. The selection is limited to 128 events and the log reader's byte budget. A missing index, a changed snapshot or a selection above either limit requires the complete history. The index is local to one thread. [Explicit thread references](0079-index-thread-history-on-demand.md) keep their separate authorization and user-message selection.

## Rollout

The [checkpoint reader](../../../packages/agent-loop/src/run-checkpoint.ts) accepts formats 1 and 2. Format 2 adds the source groups under the existing checksum. Their binary storage is limited to 384 KiB and counts toward the history cache budget. If a group cannot be represented or the combined encoding exceeds 2 MiB, the writer tries format 1. A reduction based on format 1 cannot infer earlier positions. It uses full tool reads until a reduction of a complete history can rebuild the index. Older readers ignore an unsupported checkpoint and rebuild from the events.

## Alternatives considered

- **A permanent SQLite index.** Every append would maintain the index, including in threads that never compact or open a tool result.
- **Keep the original call objects.** This would retain arguments and other payloads after their exchanges leave the active view.

## Consequences

Opening one result can leave the reduced history resident. The checkpoint grows with the number of source groups. Runs with many calls or threads with many nested recalls can still require a full read.

## References

- [Checkpoint and restart tests](../../../packages/agent-loop/src/run-checkpoint.test.ts)
- [Recall tool tests](../../../packages/tools/src/recall.test.ts)
