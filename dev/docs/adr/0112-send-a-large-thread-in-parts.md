# ADR-0112: Send a large thread in parts

**Date:** 2026-12-25

**Status:** Accepted

**Issue:** None

## Context

`WatchThread` sent the whole timeline in one WebSocket message. The answer to a ping waits behind that message, and the browser drops a connection after 15 seconds without a frame. On a link of 400 kbps with a round trip of 400 ms, a thread of 1.7 MB did not open within a minute. The browser reconnected and received the same first seconds again.

## Decision

1. A client that sends `x-harness-thread-parts: 1` can receive a large `Detail` in parts. The first part is a `Detail` with the latest entries. Each `Patch` after it adds earlier entries at the same sequence. Every part except the last carries `incomplete: true`.
2. A part can start inside a work block, because one long run can hold most of the thread.
3. The server waits for the acknowledgment of each part and sizes the next one to take about four seconds. On a fast link the second part carries everything that remains.
4. Threads under an estimated 64 KiB, and clients without the header, keep one `Detail`.
5. The browser joins the parts and publishes only the complete thread. If a conversation without a retained copy takes more than 300 ms to complete, the browser shows the first part in the read-only view that it uses for retained conversations.

## Invariants

- The joined parts equal the single `Detail` of the same read.
- No other frame of the subscription arrives between two parts.
- A dropped connection discards the parts that it delivered. The next subscription starts again with the latest entries.
- An incomplete thread is never retained, marked read or used to send a message.

## Alternatives considered

- **A longer ping timeout.** The thread would open after the whole transfer, and the browser would take longer to notice a dead connection.
- **Count arriving bytes as activity.** The browser WebSocket API does not report the progress of a message.
- **Compression alone.** It makes the transfer three to four times smaller, which helps every size, but the reader still waits for the whole thread and the limit only moves.
- **Show each part when it arrives.** Each part would move the scroll position, folds and turn list again.
- **Resume a dropped transfer.** The server would have to prove which entries the browser holds. With parts, the reader already has the latest entries.

## Consequences

This supersedes the sixth decision of [ADR-0096](0096-patch-the-watched-timeline.md) for clients with the header. A slow link pays one more round trip per part. A single message larger than the link can carry in 15 seconds still fails.

## References

- [Thread parts](../../../apps/server/src/thread-parts.ts) and [live RPC contract](../../../packages/contracts/src/workspace-rpc.ts)
- [Browser frame handling](../../../apps/web/src/workspace/services/thread-frames.ts) and [recent threads](../../../apps/web/src/queries/GetRecentThread.ts)
