# ADR-0037: Archive threads and reclaim their worktrees

**Date:** 2026-12-07

**Status:** Accepted. [ADR-0055](0055-manage-automatic-worktree-branches.md) amends the branch retention and restoration rules. [ADR-0058](0058-bind-deletion-to-reviewed-work.md) protects nested users and worktrees that Git cannot fully inspect.

## Context

Each new worktree thread creates a checkout under `~/.harness/worktrees/<project>/`. Builds and dependency installs add ignored files, such as `node_modules`, to that checkout. Nothing removes a worktree, so disk use grows with every finished task. T3 Code ships worktree cleanup off by default, and its worktrees accumulated in the same way.

A user needs a way to set a finished thread aside without losing its history. The thread history must remain the only record of the conversation ([ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md)).

## Decision

The thread catalog records an archive time for each thread. Archiving a thread removes its worktree by default when the removal cannot lose work. Unarchiving restores the worktree from the kept branch.

1. `ArchiveThread` refuses a worker thread with `WorkerThread`. A coordinator archives with all of its workers.
2. The catalog sets the archive time in one transaction that refuses an open run in the coordinator or in any worker with `OpenRun`. The server holds the thread lock for this write. A held lock with an open run also returns `OpenRun`, and a held lock without one returns `Busy`.
3. After the write, the server closes the command sessions of the coordinator and its workers. The next run after unarchive records them as lost ([ADR-0030](0030-record-command-session-closure-in-thread-history.md)).
4. The server removes the worktree only if all of these conditions hold:
   - The thread has a project, and its working directory lies under the worktree root of that project.
   - The real path of the directory is the same path under the real worktree root. A symlink to another checkout therefore holds the worktree.
   - Every thread that uses the directory is archived.
   - Git lists the real path as a linked worktree of the project.
   - `git status --porcelain --untracked-files=all` reports no tracked change and no untracked file. A Git setting that hides untracked files does not apply. Ignored files do not count.
   - The checkout is on a branch, or a branch, remote branch, or tag contains its detached commit.
5. Before removal, the catalog records the path, project, branch, and commit in `reclaimed_worktrees`. The server then runs `git worktree remove` without `--force` and keeps the branch. If Git refuses, the server deletes the record and keeps the worktree.
6. `ArchiveThread` returns the outcome: `None`, `Removed`, or `Kept` with the reason `Shared`, `UncommittedChanges`, `UnreachableCommits`, or `Unavailable`.
7. `UnarchiveThread` recreates a missing worktree from its record before it clears the archive time. It checks out the recorded branch, or the recorded commit when the branch no longer exists. A directory at the path must be a linked worktree of the same project. A failed restore or a foreign directory returns `Unavailable` and leaves the thread archived.
8. Client input to an archived coordinator unarchives it first, as `UnarchiveThread` does, and then submits the input. A retry of input that the thread already accepted returns the saved receipt and keeps the thread archived. The loop still refuses input with `Archived` when the catalog shows an archive time under the thread lock.
9. At startup, the server retries the removal for each worktree whose threads are all archived. A worktree that a user cleaned after its archive therefore leaves disk on the next start.
10. One server lock serializes worktree changes. Removal, restore with the catalog unarchive, thread deletion, and thread creation on a worktree each hold it. A thread therefore cannot start on a worktree between the idle check and the removal.
11. A recorded path stays reserved. A new worktree skips a path with a reclaim record or a thread, and the New Chat list omits reclaimed worktrees. Thread creation refuses a worktree choice that is no longer a linked worktree of the project with `NotFound`.

## Contract

- `ThreadSummary.archivedAt` holds the archive time in epoch milliseconds. It is absent for an active thread.
- `WorkspaceError` adds `Archived` and `OpenRun`.
- `ArchiveThread` returns the `WorktreeOutcome` together with the archive revision. `UnarchiveThread` returns the archive revision. Both ignore the optional `withRevision` field of the request. Clients still send it for servers that need it.

## Alternatives considered

- **Record archive events in the thread history.** The agent loop reads the history for model requests, and archive is not part of the conversation. The catalog already owns thread metadata such as settings and the read sequence.
- **Settle threads before archive, as T3 Code does.** Settle organizes the sidebar but frees no disk. Archive with removal answers the disk problem with one state.
- **Remove only after a retention period.** A delay keeps the disk cost that the user wants to recover. The kept branch already makes removal reversible.
- **Protect ignored files.** Ignored files hold most of the disk use. Protecting them would keep most worktrees.
- **Cancel an open run on archive.** A cancel is a separate, visible decision. The user stops the run first.
- **Refuse input to an archived thread.** The user would need a separate Unarchive step before every reply. A message states the intent to continue, as in Capy.

## Consequences

Archive frees the checkout and its ignored files at once. Ignored files that the user needs, such as a local `.env`, are lost with the worktree. Unarchive recreates a clean checkout of the branch, without the ignored files.

A thread on the main checkout of its project has no worktree to remove. A thread that shares its worktree with an active thread keeps the worktree until the last thread is archived.

The branch remains. Branch deletion and attachment garbage collection are outside this decision.

## References

- [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md)
- [ADR-0022](0022-share-sqlite-file-locking.md)
- [ADR-0027](0027-share-thread-settings-updates.md)
- [ADR-0030](0030-record-command-session-closure-in-thread-history.md)
- [Thread archives](../../../packages/thread-runtime/src/thread-archives.ts)
- [Thread archive service](../../../apps/server/src/thread-archive.ts)
- [Worktree reclaim](../../../apps/server/src/worktree-reclaim.ts)
- [T3 Code worktree cleanup at `0353e27`](https://github.com/pingdotgg/t3code/blob/0353e276be35d8ab1a84d0d009db8c5bb7388cdd/docs/user/project-settings.md)

## Notes

- 2026-12-10: Archiving the thread on screen now opens the next coordinator in the sidebar order, or New chat in its project, and an Undo notice offers unarchive. This browser behavior leaves the decision unchanged. The [thread archive](../ARCHITECTURE.md#a-thread-archive) section of the architecture describes it.
- 2026-12-14: Before the open-run check in item 2 can pass, archive now closes a paused worker with its recorded failure in the same transaction. A pause already answers the worker call under [ADR-0033](0033-route-worker-questions-and-messages-through-the-coordinator.md), and a stopped coordinator has no open task that could resume it. Archive never cancels a run. An open coordinator or any other open worker run still blocks archive.
- 2026-12-22: [ADR-0105](0105-track-pull-requests-beside-the-thread-history.md) lets a thread open an existing branch. When another checkout holds the recorded branch, unarchive restores the worktree detached at the recorded commit.
- 2026-12-24: [ADR-0108](0108-complete-and-snooze-threads-without-archiving-them.md) separates completion and snooze from archive. Neither reclaims a worktree. Archive takes precedence without resetting the saved lifecycle.
- 2026-12-30: `ArchiveThread` no longer waits for the removal in items 4 to 6. Deleting the ignored files of one worktree can take tens of seconds, and the server lock of item 10 made every later archive and new thread wait for it. The response now carries the outcome `None`, and the server removes the worktree 15 seconds later under the same conditions. It moves the checkout aside, removes the registration under the lock and deletes the files after releasing it. A worktree that was kept stays listed in Settings > Worktrees.
