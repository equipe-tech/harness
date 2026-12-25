# ADR-0081: Checkpoint the run history index

**Date:** 2026-12-19

**Status:** Accepted

## Context

A committed compaction lets the server keep a smaller view of a thread while a run is active. Reconstructing that view after eviction or restart used to require decoding every event. A cut alone cannot identify earlier inputs, open work, account choices or recovery records still needed by the run.

## Decision

Store one disposable index alongside the thread's history revision. Read the indexed events from the authoritative event log.

1. The [history reducer](../../../packages/agent-loop/src/run-history.ts) identifies the events a run needs. After an event append commits, the server can save an index for the latest resident reduction. This write has its own transaction. A failed index write leaves the append committed.
2. The [checkpoint](../../../packages/agent-loop/src/run-checkpoint.ts) records the cut, retained sequences before the cut, the last covered sequence, the retained count and the identifier fingerprints used to detect references to archived work. The format includes the byte order. A checksum bound to the thread detects accidental damage. The index contains no copies of message or tool payloads.
3. A cold run or follower can load the earlier sequences and the range starting at the cut. The same statement checks the schema version and thread revision. The reader validates the saved events, checks the covered endpoint and compaction, and checks newer events for references to archived state.
4. A retry for a possibly archived input, an earlier cursor, an incompatible index or a failed check takes the full read path. Full reads, including recall, keep their existing behavior.

## Rollout

The revision table has two nullable columns for the index and its checksum. The [revision triggers](../../../packages/agent-loop/src/history-revisions.ts) clear both columns when an update, deletion or out-of-order insertion advances the revision. A database without an index uses the original events until a later reduction can be saved. A schema change invalidates older checkpoints. Change the format number when the representation or the rules for discarding events change.

## Alternatives considered

- **Use only the latest cut.** Earlier unresolved work can affect the next turn.
- **Persist a second copy of the active history.** This duplicates user content on disk and introduces another representation of each event to migrate.

## Consequences

A cold run can skip older settled exchanges. Each saved reduction adds a write. The server skips indexes larger than 2 MiB. The first complete read after a partial restore may still need to fetch the rest of the log.

## References

- [Compaction policy](0013-compact-the-history-without-a-model-request.md)
- [Checkpoint and recovery tests](../../../packages/agent-loop/src/run-checkpoint.test.ts)
