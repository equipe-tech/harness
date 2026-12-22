# ADR-0091: Retain tool output with its event

**Date:** 2026-12-21

**Status:** Accepted

## Context

A bounded tool preview can omit the exact observation needed to reproduce a problem. A path in a preview helps during the run, but it stops working after the file disappears or the database moves. Including the whole output in every request would undo the preview budget.

## Decision

Keep the preview as the tool outcome in the event. When the top-level projection shortens text, link the bytes it received to that event in the same SQLite transaction. Only explicit evidence reads expand the preview.

1. A [tool invocation](../../../packages/agent-loop/src/tool-pipeline.ts) owns one capture. The capture stays outside the serializable call identity. The final outcome must match the rendered preview. Deferred [worker replies](../../../packages/agent-loop/src/worker-replies.ts) follow the same rule. Nested calls already record their actual outcomes.
2. Both [database workers](../../../packages/agent-loop/src/database-worker-append.ts) and standalone stores save the event, body and link together. A link names a thread, sequence, content digest, receipt and clipping state. The receipt binds the run, call and preview. Body identity includes the thread. Repeated bytes in the same thread share one body.
3. The [output store](../../../packages/agent-loop/src/retained-output.ts) keeps UTF-8 bytes or a smaller level 1 Zstandard frame. It verifies the stored checksum, decoded length and SHA-256 digest before returning text. A mismatched receipt or damaged frame leaves the preview visible. An upstream limit leaves an explicit clipping marker. Harness cannot recover bytes the producer already discarded.
4. A read expands up to 32 MiB of linked results, starting with the newest. Older results that do not fit keep their previews. A narrower sequence range can expand them. A search restricted to user messages skips expansion. An update that replaces the recorded outcome or a deletion drops its link. Deleting the last link removes the thread's body.

## Rollout

Create the tables during [event schema migration](../../../packages/agent-loop/src/event-schema.ts). No event rewrite is required. For older previews without a stored body, [the reader](../../../packages/agent-loop/src/tool-output.ts) derives the expected file name from the database and call identity. It checks the private directory, the file and the visible preview. A missing or unsuitable file leaves the preview intact.

## Alternatives considered

- **Only a file.** A standalone database backup would lose the middle of the output.
- **Always store a second event.** A second sequence changes receipts and recovery ordering. It also complicates the association between a preview and its source.

## Consequences

Ordinary requests keep the existing output budget. Long results can occupy both a private file and a database body. The file remains available at the path already given to the model. Compression and per-thread sharing reduce the additional SQLite cost for suitable text. A retained body write that fails aborts the event append.

## References

- [Event compression](0089-compress-large-tool-results.md)
- [Restart, clipping, rollback and deletion](../../../packages/agent-loop/src/retained-output.test.ts)
