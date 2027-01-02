# ADR-0158: Stash drafts in the browser

**Date:** 2027-01-02

**Status:** Accepted

## Context

A user who starts a message and then needs the composer for another one has to send it, delete it or copy it elsewhere. T3 Code solves this with a prompt stash: Cmd+S or Ctrl+S puts the draft aside, and a list above the composer restores or deletes it. Its stash is global, holds 100 entries and lives in browser storage.

Harness drafts also live in browser storage, but they differ in three ways. Each draft has its own key. Images reach the server as attachments, and a saved draft keeps no image bytes. A file, thread or group mention belongs to a project, and a worker mention belongs to the thread of its coordinator.

## Decision

The browser owns one stash for all projects and threads, and ports the behavior of the T3 Code stash at `4f198a3`.

1. The shortcut stashes a draft with content. In an empty composer it restores the only stashed draft, or opens the list.
2. Each stashed draft has its own storage key, so two windows never overwrite each other. Adding and taking a draft hold one Web Lock. Of two windows that take the same draft, only one receives it.
3. A stashed draft keeps its text, mentions and image bytes. It does not keep the model, the checkout or the project of the composer. It records where it was written only to check its mentions.
4. The composer clears after the write succeeds, and only if it still holds what was stored.
5. A restored draft goes below the current text, after a blank line. Its images upload again.
6. An image over its share of the storage budget is encoded again at a smaller size before it is stored.

## Invariants

- A refused operation leaves both the composer and the stash as they were.
- The stash never drops a draft to make room for another.
- A draft that is uploading an image, waiting in the outbox or being sent cannot be stashed.

## Alternatives considered

- **One storage key for the whole stash, as in T3 Code.** Every change would rewrite the images of all entries, and a window without Web Locks could overwrite a draft from another window.
- **Store the text first and attach the images later, as in T3 Code.** It clears the composer sooner, but an entry can lose its images after the composer is empty. T3 Code reports that loss. Here the draft stays in the composer until everything is stored.
- **Store attachment IDs instead of image bytes.** The server registers an upload for a message, and no rule keeps an upload that no message references.
- **Keep the stash on the server.** It would follow the user between browsers, but drafts do not, and it needs its own storage and protocol.

## Consequences

Locking Harness removes the stash with the other drafts of that workspace. The stash shares the storage quota of the browser with drafts and the background image, so it can be full before it holds 100 drafts. The composer is read-only while a large image is encoded.

## References

- [Stash storage](../../../apps/web/src/workspace/change-stash.ts)
- [Stash updates](../../../apps/web/src/app-stash.ts)
- [Mention rules](../../../apps/web/src/workspace/stash-place.ts)
- [T3 Code stash at `4f198a3`](https://github.com/pingdotgg/t3code/blob/4f198a36d7e267ad41c2972737eb818e72044c96/apps/web/src/components/chat/useComposerStash.ts)
