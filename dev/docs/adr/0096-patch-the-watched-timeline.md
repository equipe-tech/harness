# ADR-0096: Patch the watched timeline

**Date:** 2026-12-22

**Status:** Accepted. [ADR-0112](0112-send-a-large-thread-in-parts.md) supersedes item 6 and amends the `Detail` frames in items 1, 3 and 5 for clients that opt into parts.

**Issue:** [PR #279](https://github.com/equipe-tech/harness/pull/279)

## Context

A history change sent the whole timeline to each `WatchThread` subscriber. The server also projected the whole history for each change. Both costs grew with the thread, although a change usually adds one step to the open work block.

A replay of recorded histories used 410 threads from one local database. The median timeline was 19 KB, and five timelines exceeded 256 KB. The largest was 2.2 MB, and an active run sent it again up to four times per second. Opening the median thread took about 3 ms on the server and sent 17 KB.

## Decision

Keep the server as the only timeline projection owner. Send the changed part of the timeline, and project only the events that can still change it. This supersedes the full-timeline consequence of [ADR-0059](0059-send-read-status-separately-from-thread-detail.md).

1. A subscription starts with `Detail`. A client that sends `x-harness-thread-patch: 1` then receives `Patch { from, thread, timeline }`. Other clients keep receiving `Detail`.
2. The base is the timeline of the last `Detail` or `Patch` sent to the subscription, and `from` is its thread sequence. `Streaming` and `Metadata` frames do not move the base. Each edit addresses the base timeline and replaces a range of entries, or a range of steps in one work block.
3. The browser applies a patch only to the same thread at `from`. A patch that does not fit ends the watch as unavailable. The normal retry opens a subscription that starts with `Detail`.
4. The server keeps the projected entries before the latest run boundary that no earlier run or cell crosses. It reuses them only for the same event objects at the start and at the boundary.
5. The server keeps the bases of all subscriptions within an estimated 32 MiB and drops the least recently updated first. A subscription without a base receives a `Detail`. The preview server always sends `Detail`.
6. Opening a thread still sends its whole timeline.

## Invariants

- A patched timeline equals the timeline of a `Detail` frame at the same sequence.
- An incremental projection equals a projection of the full history.
- A frame never depends on a patch that the subscription dropped.

## Alternatives considered

- **Open with the last events and load older pages on demand.** A cut by event count produced a different timeline in 219 of 219 long threads. A cut at a run boundary fixes that, but the browser then needs paging, partial search and scroll anchoring to save a few milliseconds on a typical thread.
- **Send raw events and project in the browser.** Raw events carry tool output that the timeline omits. The median history is 1.1 MB, against a 19 KB timeline. Two projection owners can also disagree.
- **Patch whole entries only.** An open work block can hold hundreds of steps, so each step would resend the block.

## Consequences

Frame size follows the change instead of the thread. Each subscription holds its last timeline within the shared budget. Open watches above that budget cost as much as full details. The server keeps one sealed prefix per cached history, and its entries are shared with the last projection.

A single long run has no closed boundary, so its projection still covers the whole run. A short thread pays a small cost to look for the boundary. The first frame and reconnects keep their size. Revisit opening windows if the share of timelines above 256 KB grows.

## References

- [Timeline patch](../../../packages/contracts/src/timeline-patch.ts) and [live RPC contract](../../../packages/contracts/src/workspace-rpc.ts)
- [Timeline projection](../../../apps/server/src/timeline-projection.ts) and [run boundary](../../../apps/server/src/run-boundary.ts)
- [Thread watcher](../../../apps/server/src/thread-watch.ts), [timeline bases](../../../apps/server/src/timeline-bases.ts) and [browser frame handling](../../../apps/web/src/workspace/services/thread-frames.ts)
- [Benchmark](../../../apps/server/scripts/benchmark-thread-patch.ts)
