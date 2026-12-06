# ADR-0032: Push thread views and uncommitted text

**Date:** 2026-12-06

**Status:** Accepted

## Context

The browser needs to show assistant text before the provider finishes an item. `WatchThread` previously checked the saved revision every 250 milliseconds per open thread and sent a full detail when it changed. The server already projects the thread timeline and holds streamed text that is not yet in the history.

## Decision

The server pushes reduced thread views and uncommitted assistant text. It keeps the only projection of the timeline. The browser uses each `Detail` frame to replace its current view and each `Streaming` frame to update the uncommitted text at a UTF-16 offset.

Each subscription starts with a `Detail` frame, so reconnecting needs no cursor. The detail includes only streamed text that its timeline does not already contain. HTTP `GetThread` does not return uncommitted text.

Durable and text hints wake watchers without queuing events. Each watcher checks the revision on durable wakes and at a two-second fallback tick. The tick covers changes without a hint, such as quota expiry and appends from another process.

## Alternatives considered

- **Replay events and project on the client**, as in [T3 Code](https://github.com/pingdotgg/t3code/tree/0353e276be35d8ab1a84d0d009db8c5bb7388cdd) and [Tardigrade](https://github.com/clavia-labs/tardigrade/tree/12818f854456f8d00d406990b37f30985796261e). Replay reduces repeated data, but requires the browser to project events and track a resume cursor.
- **Send rows with revisions and byte budgets**, as in [Orca](https://github.com/stablyai/orca/tree/594fe53b6e3afc3cdab79367dbd6e4c0ef7834b1). Per-row updates bound transfer size, but require row-level reconciliation before the browser needs it.

## Consequences

The browser can display partial text, and idle watchers check the revision only on the fallback tick. A text-only update can avoid both a history read and a full timeline transfer.

A durable change still sends the full detail. Reopen this decision if the size of a `Detail` frame for a long thread becomes a problem for transfer or rendering.

## References

- [`WatchThread` contract](../../../packages/contracts/src/workspace-rpc.ts)
- [Thread watcher](../../../apps/server/src/thread-watch.ts)
- [Thread output](../../../apps/server/src/thread-outputs.ts)
