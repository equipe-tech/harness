# ADR-0047: Name and remove projects and organize threads from the sidebar

**Date:** 2026-12-09

**Status:** Accepted

## Context

The sidebar showed each project by the last segment of its folder path, and a person could not change that label or remove the project. A thread title came only from its first input. The sidebar ordered threads by activity, so an important thread could fall below newer ones. A done thread stayed read after a person opened it, with no way to flag it for later. Settings listed no added projects.

The server owns every path and the thread database, as [ADR-0003](0003-run-agents-through-one-local-server.md) requires. The browser cannot open a folder on the server machine or read its Git checkout.

## Decision

The server stores a project name, a project removal time, and a thread title, pin time, and read reset in the thread database. The sidebar and Settings change them through workspace RPCs.

1. The `projects` table gains a nullable `name` column. `RenameProject` saves a name for a project that the thread database knows. The workspace list, New chat, and `ListProjects` show the saved name, or the last folder segment when no name is saved.
2. Settings has a Projects list from `ListProjects`. Each row opens a project page with the name field, the folder path, and a Remove action behind a confirmation dialog.
3. The `projects` table gains a nullable `removed_at` column. `RemoveProject` sets it and keeps the name and every thread. The workspace list, New chat, and `ListProjects` omit a removed project and its threads. `AddProject` on the same real path clears `removed_at`, so the name and threads come back. The folder on disk never changes. New input to a thread of a removed project also clears `removed_at`.
4. A project row in the sidebar shows a collapse chevron, a New chat action, and an options menu on hover. The menu renames the project inline or opens its Settings page.
5. The `threads` table gains nullable `title` and `pinned_at` columns. A saved title replaces the title from the first input.
6. A coordinator row in the sidebar shows an options menu next to the archive action on hover, and on the selected row of a touch screen. The menu copies the folder path, copies the branch name, renames the thread inline, marks the thread unread, pins or unpins it, opens its folder in the file manager, archives it, and deletes it. A failed action shows its reason under the row.
7. The sidebar lists pinned threads first in each project, the latest pin first, then the other threads by activity.
8. `MarkThreadUnread` resets the read sequence to zero, so a finished thread shows as done again until a person opens it. Browser alerts ignore that change, because the last activity time stays the same.
9. `RevealThreadFolder` opens the thread working directory on the server machine with `open`, `explorer`, or `xdg-open`.
10. The archived thread view no longer shows a notice above the composer. A sent message still unarchives the thread.

## Invariants

- Rename, pin, and unread changes apply only to coordinators. A worker thread returns `NotFound`.
- `RemoveProject` refuses a project while any of its threads has an open run.
- A project name and a thread title are trimmed and non-empty, and a thread title has one line. A project name has at most 80 characters, and a thread title has at most 120.
- The preview refuses every change with `ReadOnly`.

## Contract

- `ListProjects` returns `{ name, path, shown }` for each project, where `shown` abbreviates the home directory as `~`.
- `RenameProject` takes `{ path, name }` and returns `{ name, path }`. It fails with `NotFound` for an unknown path.
- `RemoveProject` takes `{ path }`. It fails with `NotFound` for an unknown path and with `OpenRun` while a thread of the project runs.
- `AddProject` returns the saved name of a project that it restores.
- `RenameThread` takes `{ id, title }`. `PinThread` takes `{ id, pinned }`. `MarkThreadUnread` takes `{ id }`.
- `GetThreadLocation` takes `{ id }` and returns `{ path, branch }`. `branch` is `null` for a detached or non-Git checkout.
- `RevealThreadFolder` takes `{ id }`. It fails with `NotFound` when the folder is missing and with `Unavailable` when the opener fails.
- `ThreadSummary` carries an optional `pinnedAt`.

## Alternatives considered

- **Keep names and pins in browser storage.** Another browser or the CLI would show different names and order for the same database.
- **Record renames and pins as thread events.** These are display choices, not conversation history, and the timeline does not need them.
- **Rename the project folder on disk.** Worktrees, threads, and the agent tools depend on the path, so a folder rename breaks running work.
- **Delete the threads of a removed project.** Thread deletion already exists per thread, and a mistaken removal would lose history.
- **Allow removal only for a project without threads.** A person would need to delete or archive every thread first.

## Consequences

The read sequence can move backward only through `MarkThreadUnread`. Copy actions read the path and branch from the server, so they work for a browser on another machine. A removed project keeps its threads in the database. A new thread cannot start in a removed project until the person adds its folder again. The browser leaves an open thread of a removed project and selects a listed thread. Browser alerts keep the last status of a hidden thread, so a restored project announces no old completion.

## References

- [ADR-0003](0003-run-agents-through-one-local-server.md)
- [ADR-0025](0025-project-thread-status-from-history-and-ownership.md)
- [ADR-0037](0037-archive-threads-and-reclaim-their-worktrees.md)
- [ADR-0038](0038-delete-threads-permanently.md)
- [ADR-0044](0044-add-projects-from-sources-with-a-server-default-folder.md)
- `packages/thread-runtime/src/saved-projects.ts`
- `packages/thread-runtime/src/thread-organization.ts`
- `apps/server/src/thread-organization.ts`
- `apps/web/src/workspace/components/ThreadRowMenu.ts`
- `apps/web/src/projects/components/ProjectHeading.ts`
- `apps/web/src/settings/components/ProjectDetail.ts`

2026-12-27: [ADR-0123](0123-order-threads-by-a-saved-position.md) amends item 7. Unpinned threads follow a saved position instead of their activity.
