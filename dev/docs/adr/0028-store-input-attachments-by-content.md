# ADR-0028: Store input attachments by content

**Date:** 2026-12-06

**Status:** Accepted

**Issue:** [#61](https://github.com/equipe-tech/harness/issues/61)

## Context

The CLI and server must accept image attachments and replay them after a restart. Thread history is the conversation record, but the event log does not need to carry the image bytes.

## Decision

Store image bytes in a private content-addressed directory next to the canonical thread database. Keep only `{ id, name, mediaType, size, sha256 }` in `InputQueued` and its `UserMessage` projection. Old entries without attachments decode as empty lists.

1. An upload accepts PNG, JPEG, GIF, or WebP. The store detects the format from the bytes and rejects an unsupported format or a mismatch with the declared format. The contract names the size and count limits.
2. The store writes a private temporary file and renames it to its SHA-256 path. A SQLite upload record registers the ID only after publication. Parallel uploads of the same bytes converge on one file and one record. The first registered file name wins. An unregistered file cannot be submitted.
3. New input resolves attachment IDs before it appends anything. An unknown ID or a model without image input rejects the submission. A pending question rejects attachments because its answer is a tool result. A repeated input ID returns its receipt only when the text and ordered attachment IDs match.
4. The server exposes upload and thread-scoped readback through the workspace access middleware. Readback requires an attachment reference in the requested thread's history. Upload alone does not make a file readable through the server.
5. Providers read the bytes for each request that carries images. A missing file fails the request as `AttachmentMissing`, even when a provider could reuse a session that saw the image. Compaction and recall use file names and never read image bytes.

## Alternatives considered

- **Put the bytes in SQLite events.** History scans, projections, and compaction would read the bytes even when they need only the file name.
- **Store a path supplied by the client.** The path could change or disappear between runs. A browser cannot supply a path on the server.

## Consequences

Back up the attachment directory with the thread database. The store keeps completed uploads even if the client never submits them. This decision does not define garbage collection.

## References

- [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) defines provider session reuse and history import.
- [ADR-0013](0013-compact-the-history-without-a-model-request.md) defines compaction and recall.
- [ADR-0023](0023-park-runs-for-user-questions.md) defines question answers as tool results.
