# ADR-0032: Push thread views and uncommitted text

**Date:** 2026-12-06

**Status:** Accepted. The read status and wake rules are superseded by [ADR-0059](0059-send-read-status-separately-from-thread-detail.md). [ADR-0112](0112-send-a-large-thread-in-parts.md) amends the first `Detail` frame of a subscription for clients that opt into parts.

## Context

The browser needs to show assistant text before the provider finishes an item. `WatchThread` previously checked the saved revision every 250 milliseconds per open thread and sent a full detail when it changed. The server already projects the thread timeline and holds streamed text that is not yet in the history.

The sidebar previously fetched the workspace every two seconds to learn the status of threads it did not have open.

## Decision

The server pushes reduced thread views and uncommitted assistant text. It keeps the only projection of the timeline. The browser uses each `Detail` frame to replace its current view and each `Streaming` frame to update the uncommitted text at a UTF-16 offset.

Each subscription starts with a `Detail` frame, so reconnecting needs no cursor. The detail includes only streamed text that its timeline does not already contain. HTTP `GetThread` does not return uncommitted text.

Durable and text hints wake thread watchers without queuing events. Each thread watcher checks the revision on durable wakes and at a two-second fallback tick. The tick covers changes without a hint, such as quota expiry and appends from another process.

One workspace watcher per server reads and compares the full `Workspace` while at least one `WatchWorkspace` subscriber is connected. A new subscriber gets the latest snapshot, or waits for the first read. The watcher keeps only the newest pending snapshot for a slow subscriber. Reconnecting replaces the list without a cursor. The server owns the list order.

Durable hints from any thread and successful `CreateThread` calls wake the watcher. Text hints do not. The watcher spaces reads by at least 250 milliseconds and checks for changes without hints every five seconds. It sends a new snapshot only when the list changes. Preview sends only its first snapshot. The watcher stops when the last subscriber leaves.

## Alternatives considered

- **Replay events and project on the client**, as in [T3 Code](https://github.com/pingdotgg/t3code/tree/0353e276be35d8ab1a84d0d009db8c5bb7388cdd) and [Tardigrade](https://github.com/clavia-labs/tardigrade/tree/12818f854456f8d00d406990b37f30985796261e). Replay reduces repeated data, but requires the browser to project events and track a resume cursor.
- **Send rows with revisions and byte budgets**, as in [Orca](https://github.com/stablyai/orca/tree/594fe53b6e3afc3cdab79367dbd6e4c0ef7834b1). Per-row updates bound transfer size, but require row-level reconciliation before the browser needs it.
- **Send per-thread upserts**, as in Tardigrade's `ThreadAdded` stream. Upserts send less data per change, but the browser needs merge logic and a rule for ordering the list.

## Consequences

The browser can display partial text, and idle watchers check the revision only on the fallback tick. A text-only update can avoid both a history read and a full timeline transfer.

A durable change still sends the full detail. Reopen the detail decision if a `Detail` frame for a long thread becomes too large to transfer or render. Revisit per-thread upserts if measurements show that reading the whole workspace is too costly.

## References

- [`WatchThread` and `WatchWorkspace` contracts](../../../packages/contracts/src/workspace-rpc.ts)
- [Thread watcher](../../../apps/server/src/thread-watch.ts)
- [Workspace watcher](../../../apps/server/src/workspace-watch.ts)
- [Thread output](../../../apps/server/src/thread-outputs.ts)
