# ADR-0089: Compress large tool results

**Date:** 2026-12-21

**Status:** Accepted

## Context

The thread store appends a row per event. A tool can return a long string, which grows the SQLite file and its write-ahead log. Input receipts, lifecycle projections, tool recall and workspace triggers find their events by inspecting JSON fields. A reader can select one event without reading its neighbors.

## Decision

Keep the event metadata in `thread_events.payload` and store a large completed tool result in a nullable `output_zstd` BLOB on the same row. Both writers use the [same encoding](../../../packages/agent-loop/src/stored-tool-output.ts).

A `ToolCallFinished` event qualifies when its `Completed` outcome contains a well-formed string of at least 1,024 UTF-8 bytes. Bun compresses the UTF-8 text as one Zstandard frame at level 1. The writer keeps the full JSON if compression fails or if the frame and metadata together would take at least as many bytes as the original JSON. All other outcomes and structured values stay in JSON.

The worker prepares each batch before opening its write transaction. The SQLite insert commits the metadata and frame together. Updates and deletes use the existing history revision triggers.

## Contract

A row with a null BLOB carries the full JSON event. For a compressed row, `outcome.zstd` replaces `outcome.content`. Version 1 records the original serialized event size in UTF-8 bytes and UTF-16 code units, plus an xxHash32 checksum of the frame seeded with the xxHash32 of the two decimal sizes joined by a colon. The checksum detects accidental damage. Readers require a recognized version, matching bytes and valid UTF-8. They reconstruct the original outcome before validating the stored event schema. A missing or damaged frame fails the read.

Log queries budget the original UTF-8 bytes. Decode batches and cache admission budget the original UTF-16 code units. When a nested result qualifies for compressed retention, the reader can reuse its validated frame.

## Rollout

The thread store adds the nullable column during its normal schema migration. It leaves existing events untouched. New and old rows can share a thread. Tools copying stored events must include the BLOB or restore the complete JSON first.

Once a writer has committed compressed rows, every reader needs support for this encoding. Before returning to an older reader, restore a pre-upgrade backup or convert the compressed rows back to full JSON with a compatible reader. Dropping the column alone loses the results.

## Alternatives considered

- **Compress each transaction.** Reading one event would require locating and decoding its containing batch. Keeping indexed fields available would also require a projection alongside the batch.
- **Store results by content in a separate table.** Sharing repeated values would require reference management for thread deletion and replacement. The savings depend on how often identical results occur.
- **Keep every result in JSON.** This preserves direct access to the full value from SQL and avoids decompression during replay. It also keeps large strings in every affected row.

## Consequences

The public event schema, sequence numbers and acknowledgement boundaries stay the same. A full replay pays the decompression cost and can still hold the expanded strings in memory. The disk savings apply to newly written, compressible results.

## References

- [Grouped event appends](0082-group-waiting-event-appends.md)
- [Tool source lookup](0086-locate-tool-sources-in-run-checkpoints.md)
- [History decoding](../../../packages/agent-loop/src/saved-thread-history.ts)
- [Storage and recovery tests](../../../packages/agent-loop/src/stored-tool-output.test.ts)
- [Storage benchmark](../runbooks/read-the-server-trace.md#compare-event-storage-formats)
