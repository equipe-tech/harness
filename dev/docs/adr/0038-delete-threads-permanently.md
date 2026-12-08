# ADR-0038: Delete threads permanently

**Date:** 2026-12-07

**Status:** Accepted

## Context

Archive sets a thread aside and keeps its history ([ADR-0037](0037-archive-threads-and-reclaim-their-worktrees.md)). A user also needs to remove a thread that has no further value, together with the disk space of its worktree. Harness keeps all data on the local machine, so a soft delete would keep the bytes that the user wants to remove.

## Decision

`DeleteThread` removes a coordinator, its workers, and their thread histories permanently. It also removes the worktree of the coordinator, including uncommitted changes, when no other thread uses it.

1. `DeleteThread` refuses a worker thread with `WorkerThread`. A coordinator is deleted with all of its workers.
2. The catalog deletes the thread events and the catalog rows of the coordinator and its workers in one transaction. The transaction refuses an open run in any of those threads with `OpenRun`. The server holds the thread lock for this write, as for an archive.
3. After the write, the server closes the command sessions of the deleted threads.
4. The server removes the worktree only if all of these conditions hold:
   - The thread has a project, and its working directory lies under the worktree root of that project.
   - No remaining thread, archived or active, uses the directory.
   - Git lists the directory as a linked worktree of the project.
5. The server runs `git worktree remove --force`, which discards tracked changes and untracked files. The branch stays. A missing worktree only drops its reclaim record.
6. `DeleteThread` returns the worktree outcome: `None`, `Removed`, or `Kept` with `Shared` or `Unavailable`.
7. `GetThreadDeletion` reports the number of workers and the state of the worktree before the deletion: `Clean`, `UncommittedChanges`, `UnreachableCommits`, `Shared`, or `Unavailable`. The browser asks for confirmation with this report and names the work that the deletion discards.

## Alternatives considered

- **Soft delete with a retention period.** Capy restores deleted data on request and purges it later. A local tool gains little from a hidden copy, and the copy keeps the disk use.
- **Hide the thread and offer Undo before the purge.** A short delay protects against a misclick, but the confirmation dialog already asks for an explicit answer.
- **Keep a worktree with uncommitted changes.** The user asked for a deletion that frees the disk. The dialog names the uncommitted changes before the user confirms.
- **Delete the branch.** The branch costs almost no disk and can hold the only copy of committed work.

## Consequences

A deletion cannot be undone. Uncommitted changes and commits that no branch, remote branch, or tag holds are lost with the worktree.

The content-addressed attachment store keeps the uploads of a deleted thread, because another thread or an unsent draft can share the same blob ([ADR-0028](0028-store-input-attachments-by-content.md)). Attachment garbage collection is outside this decision. The per-thread lock files also stay.

A parked Claude process of a deleted thread retires when its idle time ends or when the cache evicts it.

## References

- [ADR-0028](0028-store-input-attachments-by-content.md)
- [ADR-0037](0037-archive-threads-and-reclaim-their-worktrees.md)
- [Thread deletions](../../../packages/thread-runtime/src/thread-deletions.ts)
- [Thread deletion service](../../../apps/server/src/thread-deletion.ts)
- [Capy data deletion](https://docs.capy.ai/admin/security#delete-your-data)
