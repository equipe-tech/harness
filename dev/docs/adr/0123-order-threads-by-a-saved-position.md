# ADR-0123: Order threads by a saved position

**Date:** 2026-12-27

**Status:** Accepted

**Related:** [ADR-0047](0047-name-and-remove-projects-and-organize-threads.md), [ADR-0108](0108-complete-and-snooze-threads-without-archiving-them.md)

## Context

ADR-0047 says that the sidebar lists unpinned threads by activity. The server reads the list by project and thread ID, a random UUID, and the browser did not sort it again. A new thread could appear anywhere in its project.

Sorting by activity would move rows while agents work. The Inbox already orders the threads that need a person.

## Decision

Each coordinator has a saved position, and the sidebar lists the highest position first.

1. The `threads` table gains a nullable `position` column in epoch milliseconds. It accepts fractions, so a later change can place a thread between two others with one write. Workers have no position.
2. SQLite triggers in the [thread positions](../../../packages/thread-runtime/src/thread-positions.ts) module set the position when a coordinator is created, pinned, unpinned, unarchived, reopened or woken. They cover the browser, agents and automatic wakes alike. The new position is the current time, or one above the highest position when the clock has not passed it. An index on `position` finds the highest without a table scan. A start that the sidebar already lists keeps the time of its request, however long its checkout takes. Other new threads take their position when they are saved, which is when they first appear.
3. Runs, messages, reads, renames and group changes never move a thread.
4. The migration places a pinned thread by its pin time and any other thread by the last activity in `thread_workspace_state`. A database without that table uses the last event of each thread instead.
5. The server keeps its order by project and thread ID. Workspace deltas depend on that order.
6. The browser sorts once for each workspace update that changes a row, after it applies the delta. Rendering and streamed text never sort by position.
7. Projects keep their path order and groups their name order. Activity lists each status by position across projects. Inbox, Snoozed, Completed and Archived keep their own orders.

## Alternatives considered

- **Sort by last activity.** Rows would move under the pointer while agents work.
- **Sort in the workspace query.** The delta protocol, the pending starts and the cached projection all share the current order, and the primary key provides it.
- **Sort on each render.** The sidebar renders for changes that cannot affect the order.
- **Derive the position from existing times.** The catalog has no creation time, and a person could not choose a place later.
- **Backfill from the first event of each thread.** This reads the history of every thread during startup, even when the activity is already saved.

## Consequences

Threads from before the migration start in the order of their last activity, not their creation. Undoing an archive or a completion moves the thread to the top. A thread without a position keeps the order of the server below the others.

An older build ignores the column. The triggers stay in the database and keep positions current until an upgrade.

## References

- [Catalog migration](../../../packages/thread-runtime/src/thread-catalog-schema.ts)
- [Sidebar order](../../../apps/web/src/workspace/sidebar-order.ts)
- [Workspace deltas](../../../packages/contracts/src/workspace-sync.ts)
