# ADR-0124: Place threads by dragging them

**Date:** 2026-12-27

**Status:** Accepted

**Related:** [ADR-0123](0123-order-threads-by-a-saved-position.md), [ADR-0047](0047-name-and-remove-projects-and-organize-threads.md)

## Context

ADR-0123 gave each coordinator a saved position. A drag could only move threads between groups, and only in a project that already had a group. A person could not choose the place of a thread.

## Decision

A person can place threads above or below another thread of the same project.

1. `PlaceThreads` names the moved threads with their observed groups, an anchor thread and a side. The server chooses the positions. The browser never sends one, because its list can be older than the saved order.
2. One transaction checks the threads and the anchor, joins the group of the anchor when the request names it, and writes the positions. A changed group or a missing thread refuses the whole request.
3. The moved threads keep their relative order and share the space between their two neighbors. The neighbors include every coordinator in the database, so the order across projects in Activity stays consistent.
4. When the space is too small, the server also moves the fewest following threads that restore it, starting with 32 and doubling. Positions never need a rebuild of the whole table.
5. Pinned threads have one order for the project, and other threads have one for each group. A drag between the pinned and unpinned parts does not change the pin.
6. Pinned threads follow their position, not their pin time. Pinning still raises a thread to the top.
7. The browser shows the move at once. It keeps that place until the list shows that the thread left its earlier position. Pins, placements and group changes of one thread reach the server in the order of the actions. A refused move returns, and its row reports the reason unless a later move replaced it.
8. **Move up** and **Move down** in the thread menu do the same without a pointer.

## Alternatives considered

- **Send the new position from the browser.** Two windows can compute the same position from different lists.
- **Save an array of thread IDs for each project.** Each move would rewrite the array, and new threads would need a merge.
- **Use text keys that grow between two neighbors.** The column is already numeric, and redistribution is rare and bounded.
- **Pin or unpin on a drag between the two parts.** An imprecise drop would change more than the order.

## Consequences

A thread that is pinned, unpinned, unarchived, reopened or woken still goes to the top and loses its chosen place. A server without `PlaceThreads` refuses the move, and the browser returns the thread.

## References

- [Thread placements](../../../packages/thread-runtime/src/thread-placements.ts)
- [Pending changes](../../../apps/web/src/workspace/thread-changes.ts)
- [Sidebar drag](../../../apps/web/src/workspace/components/SidebarDrag.ts)
