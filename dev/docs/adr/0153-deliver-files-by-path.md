# ADR-0153: Deliver files by path

**Date:** 2027-01-02

**Status:** Accepted

**Amends:** [ADR-0028](0028-store-input-attachments-by-content.md) on accepted types, limits, stored file names and withholding.

## Context

The composer accepted four images and refused every other file. A paste above the 10,000 character limit of a message was cut with a notice. T3 Code already solves both: it stores a file on the server and tells the model where it is, and it turns a long paste into a text file.

## Decision

A message can carry any regular file. The model reads the file with its tools, from the path in the message. We port the T3 Code solution and change only what our history, transport and composer require.

1. An attachment is an image or a file. PNG, JPEG, GIF and WebP keep the rules of ADR-0028. A file adds its absolute `path` in the attachment store and, for a PDF that the server can count, its `pages`. Saved events without these fields still decode as images.
2. A file is stored as its SHA-256 digest plus a checked extension, so the original name never becomes part of a path. The stored file is read-only. Its attachment ID covers the name, type and digest.
3. The request projection adds one note per file with its name, type, size and path. Names and paths are quoted as JSON strings with line separators escaped, so a name cannot end the note. Every provider and model receives the note, including after compaction and in history that a side chat inherits.
4. Claude also receives a PDF as a document block when the conservative page scan can count it. All documents of a request share 100 pages and the 10 MiB attachment budget of Claude. Images use the budget first, then the newest documents. Any other PDF goes by path only, never as an error.
5. When Claude refuses a request that carries a document, the loop records `AttachmentsWithheld` with `documents: true` and repeats the request once without it. Later requests keep the path.
6. A file can have 20 MiB and a message 100 attachments, at most four of them images. `fileSizeLimit` and `inputAttachmentLimit` own the limits.
7. Pasted text becomes `pasted-text.txt` from 32 KiB, or earlier when it does not fit the message. Paste as text keeps it inline. Folders and empty files are refused with a reason.
8. A client announces file support with `x-harness-file-attachments`. Without it, the server refuses file uploads and sends the file name as message text.

## Alternatives considered

- **Keep the 50 MB and 2 GB limits of T3 Code.** It streams uploads over HTTP. Our upload is one base64 RPC that holds the body in memory.
- **Put the text of a file in the message.** It spends context on content that the model may not need, and history would repeat it in each request.
- **Put a file in the message text as a chip, like an image.** Mentions are a stored wire type, and a pasted file often arrives when the message has no room for another name.
- **Send PDFs by path only.** Simpler, but the model then needs a tool to see the layout of a page.

## Consequences

The path is absolute. Moving the thread database breaks the paths in earlier messages, although the browser can still open the files. The store keeps files after a thread is deleted, as it does for images ([ADR-0038](0038-delete-threads-permanently.md)). Document tokens are estimated at 3,000 per page, a planning allowance. No live Claude request has confirmed document blocks or the wording of their rejection.

## References

- [T3 Code at `4f198a3`](https://github.com/pingdotgg/t3code/tree/4f198a36d7e267ad41c2972737eb818e72044c96) (MIT)
- [Attachment store](../../../packages/agent-loop/src/attachment-store.ts)
- [File notes](../../../packages/agent-loop/src/file-notes.ts) and [documents](../../../packages/agent-loop/src/request-documents.ts)
- [Composer intake](../../../apps/web/src/workspace/attachment-intake.ts)
