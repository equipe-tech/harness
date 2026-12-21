# ADR-0090: Keep replay checkpoints small

**Date:** 2026-12-21

**Status:** Accepted

## Context

An active thread needs the exact events behind its pending work, tool results, provider account, measurements and model context. A projected message list can answer a narrower question than the loop asks when it resumes a run. Persisting a second representation of each completed exchange adds a write, another copy of tool output and a format to validate before the next request.

## Decision

Keep a disposable sequence index after compaction. Keep materialized loop projections in memory. The [event log](../../../packages/agent-loop/src/thread-store.ts) remains the sole source for rebuilding them.

1. On an ordered extension the [history cache](../../../packages/agent-loop/src/thread-history-cache.ts) reads a boundary row and later sequences. The boundary confirms continuity without transferring its payload. Reuse requires the same revision and schema with the invalidation triggers present.
2. Before the first cut, a cold reader validates and folds the original events. After a cut it can use the [run checkpoint](0081-checkpoint-the-run-history-index.md) and [tool source positions](0086-locate-tool-sources-in-run-checkpoints.md). Missing coverage, edits and references to discarded state can force a full read.
3. Checkpoint publication is independent of the event receipt. A read optimization cannot move a cut, discard a source, make a summary visible to a provider or change which run can recover a tool call.

## Alternatives considered

- **Compressed pages of completed runs.** Pages can reuse a settled prefix. Carrying complete events and projection references duplicates data on disk and requires decoding and validating both representations. Separating nested output into more frames adds another lifetime and integrity check.
- **A snapshot of model messages alone.** This omits operational state. Reconstructing calls, commands, pending inputs and recovery from the log would still be necessary.

## Consequences

A cold run with no compaction pays for replay. A future format must preserve the complete run view and justify its storage, write cost and retained memory. The [paired benchmark](../runbooks/read-the-server-trace.md#compare-run-checkpoints) checks the same events and loop projections with and without the index. It measures empty caches on open workers separately from the first read in fresh processes.
