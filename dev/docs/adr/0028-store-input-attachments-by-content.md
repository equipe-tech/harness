# ADR-0028: Store input attachments by content

**Date:** 2026-12-06

**Status:** Accepted

**Issue:** [#61](https://github.com/equipe-tech/harness/issues/61)

## Context

The CLI and server must accept image attachments and replay them after a restart. Thread history is the conversation record, but the event log does not need to carry the image bytes.

## Decision

Store image bytes in a private content-addressed directory next to the canonical thread database. Keep only `{ id, name, mediaType, size, sha256 }` in `InputQueued` and its `UserMessage` projection. Old entries without attachments decode as empty lists.

1. An upload accepts PNG, JPEG, GIF, or WebP. The store detects the format from the bytes and rejects unsupported formats or a mismatch with a supplied type. It does not decode images. Only the upload RPC uses the larger body limit. The other workspace RPCs keep their 64 KiB body limit.
2. The store writes a private temporary file and renames it to its SHA-256 path. A SQLite record registers the attachment ID after publication. The ID hashes the name and the blob digest together. Two names for the same bytes have separate IDs and share one blob. Existing IDs remain valid. A re-upload repairs a damaged blob. The store checks blob size and digest before returning bytes, and removes staging directories older than one hour when it opens.
3. New input resolves attachment IDs before it appends anything. An unknown ID or a model without image input rejects the submission. A pending question rejects attachments because its answer is a tool result. A repeated input ID returns its receipt only when the text and ordered attachment IDs match.
4. The server exposes upload and thread-scoped readback through the workspace access middleware. Readback requires an attachment reference in the requested thread's history. Upload alone does not make a file readable through the server.
5. A shared request projection selects inline images before either provider reads bytes. It demotes images to file names when the model does not accept images, when history records withholding, or when a request exceeds the provider's image budget. It keeps the newest images first. Each occurrence counts against the budget, even when the bytes are identical. Claude and Codex each budget 10 MiB of raw images per request. The context estimate uses the same projection and estimates each inline image at 1,600 tokens, a planning allowance rather than a provider token count.
6. If the provider rejects an image before producing output, the loop appends `AttachmentsWithheld { runId, through }` and repeats the request once. `through` is the sequence of the latest accepted input in the rejected request. Later requests send attachments at or before that sequence by name with a fixed note. A subsequent input can carry a corrected image. A second `ImageRejected` pauses the run. The CLI and browser timeline show the reason.
7. A missing or changed inline file fails the request as `AttachmentMissing`, even when Claude could reuse a session that saw the image. Claude encodes only the images it sends. The session prefix includes the projected messages, so a change in projection forces replay rather than reusing images that are no longer inline. Compaction summaries and recall name files without reading bytes.
8. The per-image upload limit stays at 5 MiB. Claude Haiku 4.5 and GPT-5.6 Luna each read a 5,241,856-byte PNG and returned the word in it. A model declares image input only after it reads the smaller probe PNG.

## Alternatives considered

- **Put the bytes in SQLite events.** History scans, projections, and compaction would read the bytes even when they need only the file name.
- **Store a path supplied by the client.** The path could change or disappear between runs. A browser cannot supply a path on the server.
- **Decode images on upload.** A local decoder cannot guarantee provider acceptance. Withholding recovers from provider-specific restrictions and also works for images already in history.

## Consequences

Back up the attachment directory with the thread database. The store keeps completed uploads even if the client never submits them. This decision does not define garbage collection.

## Later clarification

2026-12-08: Input can carry images without text. `SubmitThreadInput` and `CreateThread` accept blank text when the input has at least one attachment ID. Blank text without an attachment, the length limit, the attachment limit, and the question answer rules stay as before. The CLI sends blank text when `--attach` is given without a prompt. Claude and Codex requests then carry the images without a text part. When Claude cannot import structured history and replays several messages as labeled text, the image-only message gets a `USER:` role label before its images, which is a label and not a prompt. When the request projection withholds every image of such an input, the omission note is the whole text. Harness never writes a prompt for the user. Compaction and recall already name the files, the thread title falls back to `Untitled thread`, and the turn navigator names the images.

## References

- [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) defines provider session reuse and history import.
- [ADR-0013](0013-compact-the-history-without-a-model-request.md) defines compaction and recall.
- [ADR-0023](0023-park-runs-for-user-questions.md) defines question answers as tool results.
