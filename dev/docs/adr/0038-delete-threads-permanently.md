# ADR-0038: Delete threads permanently

**Date:** 2026-12-07

**Status:** Accepted. [ADR-0055](0055-manage-automatic-worktree-branches.md) amends the branch retention and restoration rules. [ADR-0058](0058-bind-deletion-to-reviewed-work.md) amends confirmation and recovery.

## Context

Archive sets a thread aside and keeps its history ([ADR-0037](0037-archive-threads-and-reclaim-their-worktrees.md)). A user also needs to remove a thread that has no further value, together with the disk space of its worktree. Harness keeps all data on the local machine, so a soft delete would keep the bytes that the user wants to remove.

## Decision

`DeleteThread` removes a coordinator, its workers, and their thread histories permanently. It also removes the worktree of the coordinator, including the uncommitted changes that the user confirmed, when no other thread uses it.

1. `DeleteThread` refuses a worker thread with `WorkerThread`. A coordinator is deleted with all of its workers.
2. `GetThreadDeletion` reports the number of workers and the worktree before the deletion. The worktree state is `Removable`, `Shared`, or `Unavailable`. A removable worktree lists every loss: `UncommittedChanges`, `UnreachableCommits`, or both. The browser asks for confirmation with this report and names the work that the deletion discards.
3. `DeleteThread` carries the report that the user confirmed. Under the worktree lock of [ADR-0037](0037-archive-threads-and-reclaim-their-worktrees.md), the server computes the report again. A different report returns `DeletionChanged` and deletes nothing, and the browser shows the new report.
4. The catalog deletes the thread events and the catalog rows of the coordinator and its workers in one transaction. The transaction refuses an open run in any of those threads with `OpenRun`. The server holds the thread lock for this write, as for an archive.
5. For a removable worktree, the same transaction saves a pending discard with the path, the project, and the confirmed losses. After the write, the server closes the command sessions of the deleted threads.
6. The server removes the worktree only if all of these conditions hold:
   - The thread has a project, and its working directory lies under the worktree root of that project.
   - The real path of the directory is the same path under the real worktree root.
   - No remaining thread, archived or active, uses the directory.
   - Git lists the real path as a linked worktree of the project.
   - The worktree has no loss outside the confirmed losses.
7. The server runs `git worktree remove`, with `--force` only for confirmed uncommitted changes. The branch stays. The server then drops the pending discard. A missing worktree only drops its reclaim record.
8. At startup, the server finishes each pending discard with the same conditions. A stop between the catalog write and the removal therefore does not leave the worktree on disk.
9. `DeleteThread` returns the worktree outcome: `None`, `Removed`, or `Kept` with a reason. When the server keeps a worktree that the dialog promised to remove, the dialog states the reason.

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
