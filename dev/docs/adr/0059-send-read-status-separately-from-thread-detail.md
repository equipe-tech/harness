# ADR-0059: Send read status separately from thread detail

**Date:** 2026-12-12

**Status:** Accepted. [ADR-0112](0112-send-a-large-thread-in-parts.md) amends the first `Detail` frame of a subscription in item 1 for clients that opt into parts.

**Issue:** [PR #154](https://github.com/equipe-tech/harness/pull/154)

## Context

Acknowledging a successful run can change a thread from `Done` to `Idle` without adding an event. Sending the whole timeline for that change repeats a history read and transfer. Pacing all reads alike also makes a user command wait behind background activity.

## Decision

Keep the server as the only timeline and status projection owner. Send a status-only frame when the read sequence alone changes the visible status. This supersedes the read status and wake rules of [ADR-0032](0032-push-thread-views-and-uncommitted-text.md).

1. Each `WatchThread` subscription still starts with `Detail`. A client that sends the RPC header `x-harness-thread-metadata: 1` can also receive `Metadata { id, sequence, status }`. Other clients receive `Detail` for the same transition.
2. If the latest run ended successfully, the watcher compares its end sequence with the read sequence. It can send `Metadata` only if the rest of the revision is unchanged, the observed sequence is not ahead and no branch refresh is pending. The browser applies it only to the same thread and sequence, and only for a transition between `Done` and `Idle`.
3. Watchers coalesce hints by kind. Interactive commands and acknowledgments of a done thread bypass background pacing. A branch hint forces a fresh detail even at the same revision. Neither branch nor text hints wake the workspace list.

## Alternatives considered

- **Infer read status in the browser.** Another client can move the read sequence, and a new run can start before the acknowledgment arrives.
- **Send a full detail for every read change.** The cost grows with the thread even when only the badge changes.

## Consequences

An acknowledgment that changes no visible status needs no frame. The server still sends the full timeline for a history change. Reconnects need no cursor, and clients need no event replay.

## References

- [Live RPC contract](../../../packages/contracts/src/workspace-rpc.ts) and [subscription negotiation](../../../apps/server/src/workspace-handlers.ts)
- [Thread watcher](../../../apps/server/src/thread-watch.ts), [workspace watcher](../../../apps/server/src/workspace-watch.ts) and [shared wake handling](../../../apps/server/src/thread-changes.ts)
- [Browser frame handling](../../../apps/web/src/workspace/services/thread-frames.ts)
