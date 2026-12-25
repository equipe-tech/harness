# ADR-0112: Send a large thread in parts

**Date:** 2026-12-25

**Status:** Accepted

**Issue:** None

## Context

`WatchThread` sent the whole timeline in one WebSocket message. The answer to a ping waits behind that message, and the browser drops a connection after 15 seconds without a frame. On a link of 400 kbps with a round trip of 400 ms, a thread of 1.7 MB did not open within a minute. The browser reconnected and received the same first seconds again.

## Decision

1. A client that sends `x-harness-thread-parts: 1` can receive a `Detail` above 64 KiB in parts. The first message is `Latest`, a thread with the newest entries that fit in 32 KiB. When none fits, the server leaves it out.
2. The encoded thread follows as text in `Part` messages, cut at any character. The browser joins the text and decodes the thread once, after the last part. A cut never depends on the size of one entry, one answer or the streaming draft.
3. The server waits for the acknowledgment of each part and sizes the next one to take about four seconds. On a fast link the second part carries everything that remains. No part is planned below 8,192 UTF-16 units. A unit needs at most three bytes on the wire, so that part is at most 24 KiB and takes about 8 seconds at 3 kB/s.
4. Smaller threads, and clients without the header, keep one `Detail`.
5. The browser publishes only the complete thread. If a conversation without a retained copy takes more than 300 ms to complete, the browser shows `Latest` in the read-only view that it uses for retained conversations.
6. The early view starts at the start of a turn, or at the last final answer before it. The work that the cut left without its start stays out, so the folds, rows and pages of the early view equal the end of the complete view. If the entries hold neither, the turn is still open and unfolded, and the early view shows them all.
7. The early view belongs to the watch that received it. It disappears when the thread arrives, the watch ends, or a new attempt starts without `Latest`.

## Invariants

- The joined parts equal the single `Detail` of the same read.
- No other frame of the subscription arrives between two parts.
- A dropped connection discards the parts that it delivered. The next subscription starts again with the latest entries.
- An incomplete thread is never retained, marked read or used to send a message.

## Alternatives considered

- **A longer ping timeout.** The thread would open after the whole transfer, and the browser would take longer to notice a dead connection.
- **Count arriving bytes as activity.** The browser WebSocket API does not report the progress of a message.
- **Compression alone.** It makes the transfer three to four times smaller, which helps every size, but the reader still waits for the whole thread and the limit only moves.
- **Cut the timeline by entries and steps.** Each part would be a valid patch, but the server would need a size for every entry, one large entry could not be cut, and every patch would repeat the thread fields.
- **Show each part when it arrives.** Each part would move the scroll position, folds and turn list again.
- **Resume a dropped transfer.** The server would have to prove which entries the browser holds. With parts, the reader already has the latest entries.

## Consequences

This supersedes the sixth decision of [ADR-0096](0096-patch-the-watched-timeline.md) for clients with the header. For them it also amends the first `Detail` frame in [ADR-0032](0032-push-thread-views-and-uncommitted-text.md), [ADR-0059](0059-send-read-status-separately-from-thread-detail.md) and ADR-0096. A slow link pays one more round trip per part and receives the latest entries twice.

## References

- [Thread parts](../../../apps/server/src/thread-parts.ts) and [live RPC contract](../../../packages/contracts/src/workspace-rpc.ts)
- [Browser frame handling](../../../apps/web/src/workspace/services/thread-frames.ts) and [recent threads](../../../apps/web/src/queries/GetRecentThread.ts)
