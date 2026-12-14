# ADR-0064: Allow thread-linked Desktop reports

**Date:** 2026-12-14

**Status:** Accepted

## Context

An agent can export a PDF, screenshots and a ZIP archive to the user's Desktop so they survive worktree cleanup. The links in the saved reply previously failed even when the files existed. The Desktop also contains unrelated personal files.

## Decision

Allow reports under the server user's `~/Desktop` as well as system temporary roots. This supersedes item 2 of [ADR-0062](0062-scope-message-file-previews-to-the-thread.md).

1. Outside the working directory require an absolute path, an allowed report extension and an exact reference in saved assistant text from this thread. Include ZIP archives for download without extraction. Check ownership where the system provides a user ID.
2. For Desktop reports, require a creation time between the first thread event and the latest matching reply. Reject files modified after that reply. Check the opened descriptor and fail closed if the required timestamps are missing.
3. Keep the same authorization for read and reveal, including the private path, link and 10 MiB restrictions.

## Alternatives considered

- **Allow every referenced home file.** A reply could expose unrelated personal documents.
- **Require a new upload.** This would not repair links already saved in thread history.

## Consequences

The time window limits which files a link can expose, but does not prove authorship. A file edited after the reply needs a new matching reply. These links still refer to live files, not archived copies.

**2026-12-14:** The server compares descriptor change times across a read, not against the reply. Metadata updates alone can change that timestamp. An edit that preserves the modification time before the read may go undetected. Desktop reveal also requires a verified file ID path on macOS. Where unavailable, including Linux, the server rejects reveal and returns `canReveal: false` on reads.

## References

- [Message file authorization](../../../apps/server/src/message-file.ts) and [tests](../../../apps/server/src/message-file.test.ts)
- [Saved assistant references](../../../packages/agent-loop/src/thread-store.ts)
