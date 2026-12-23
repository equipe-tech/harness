# ADR-0103: Isolate a worker in its own worktree

**Date:** 2026-12-22

**Status:** Accepted

**Supersedes:** the rejected alternative "A new worktree for each worker" of [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md) and its consequence that every worker shares the working directory of its coordinator.

## Context

Workers share the working directory of their coordinator. Patch locks serialize patches to one file but do not stop two workers from making changes that conflict, and a worker that runs commands can change any file.

ADR-0031 rejected a worktree for each worker because a project need not be a Git repository, and because a worktree hides the uncommitted changes of the coordinator. A snapshot commit that includes those changes answers the second reason. The first one limits the feature to Git checkouts.

## Decision

`delegate` takes `isolate: true`. Such a worker runs in its own linked Git worktree that starts from a snapshot of the coordinator's checkout, and its reply tells the coordinator how to apply its changes. The default stays the shared directory.

1. After the tools of the response finished, and before it records the delegation, the loop asks an optional checkout port for a snapshot. `TaskDelegated` records its commit as `isolation.base`. A failed snapshot is a tool error for that call, and the other delegations of the response go ahead. A loop without the port and a read-only role refuse `isolate`.
2. The snapshot holds the tracked, staged, and untracked content of the checkout, without ignored files. It is built in a copy of the index, so the index, `HEAD`, stash, files, and configuration of the coordinator do not change. It is refused outside a Git working tree, with unmerged files, with submodules or nested repositories, and with more than 4096 untracked files or 128 MiB of them. In a sparse checkout it keeps the files outside the sparse patterns.
3. Snapshots and results are commits under `refs/harness/tasks/<worker>/<task>/`, in `base`, `result`, and `start` when the worktree holds work that the base does not. Files that no result holds are saved under `refs/harness/tasks/<worker>/removed/` before a removal. None of these are branches. Each ref is created once.
4. The server keeps one row per isolated worker in `task_worktrees` and writes it before it adds the worktree, under `~/.harness/task-worktrees/<repository>/<worker>`. The worker's working directory is that worktree, plus the subdirectory of the coordinator. Its system prompt is the coordinator's, with paths into the coordinator's checkout rewritten, and a note about the isolation. A linked path to the project is rewritten as the repository root only when it resolves to that root. A repository that holds the home directory gets no rewritten path.

   Harness adds the worktree locked, with a reason that names the worker, writes the worker ID into Git's directory for that worktree, and unlocks it. Before it delivers a task, saves files, or removes a worktree, the path must not be a link, its Git directory must belong to the saved repository, that registration must point back to the path, and the lock reason or the written ID must name the worker. Harness changes nothing at any other path and names it in the failure. A worker thread that was saved with another directory fails its call.
5. A result is saved before `TaskFinished`, for a worker that finished, failed, or was cancelled. The server closes the command sessions of the worker first. The reply starts with the worktree path, the base, the result, one command that applies the difference to the coordinator's checkout without a commit, and up to 50 changed files. The command comes first, so a bounded tool result keeps it. A saved result is returned without staging anything. If the server stopped before it moved `HEAD` to the result, it moves it later, only while the index still holds that result. A result that cannot be saved is reported in the reply with the path and reason, and the task still finishes. That includes a worktree that is gone and a repository that the worker nested in it, whose path the reason names. It does not block the worker's next task.
6. A task that closes without a reply, through `stop_worker`, Cancel, or a run end, gets its result after the server stopped the worker. The server also saves a missing result before the worker's next task and at startup.
7. `message_worker` keeps the worktree of the worker. The redelegation copies the isolation. The server keeps the last reported result of each worker, which starts as the first snapshot. It moves only after the loop recorded a reply that carries the command for that result. The base of a new task is the last reported result, so its command holds every change that no recorded reply reported. When that includes work of earlier tasks, the reply says so, lists the files that changed before this task started, and names that commit. It tells the coordinator to use the commit as the base only if every listed change is already in the checkout. A `stop_worker` result gives a command for a result that does not exist yet, so it never counts as reported. The worker does not see changes that the coordinator made after the first snapshot.
8. Archive saves missing results and removes the worktree without `--force`. Deletion removes the worktrees only after it commits the deletion, so a refused deletion changes nothing. The task history is gone by then, so a result that is still missing is saved under `removed/` instead. Before a removal, also at startup for a deleted thread, the server saves every tracked and untracked file that no result holds. A worktree is marked ready only after its add finished and it was unlocked, and the server clears the mark before it recreates one. A worktree that is not marked ready, or that still carries the lock of its add, holds no work of the worker, and the server removes it with `--force`. It keeps a worktree whose files it cannot save, and it removes with `status.showUntrackedFiles=all`. The refs stay. A later delivery recreates a removed worktree from the last state that was saved from it, which can hold files that no result holds. New chat does not offer task worktrees.
9. The server tries three times in a row to prepare the worktree and the refs of a task. It then records the reason for that call and stops any run of the worker. The loop settles the call with a failed result that carries the error. `message_worker` tries again. A worktree that lost its `.git` file still holds the worker's files, so the reason names the directory and says to move it aside first.

## Invariants

- A worker whose first delegation was isolated never runs in the coordinator's checkout.
- Harness changes nothing at a task worktree path that it cannot verify as the worktree of that worker.
- A task has at most one result commit.
- A change that a worker saved stays in its next command until a recorded reply reports it.
- Harness removes a task worktree that a worker used only with `git worktree remove`, without `--force`.
- Harness never moves a branch, `HEAD`, or the index of the coordinator.

## Alternatives considered

- **`git stash create`.** It omits untracked files.
- **A branch for each task.** Branches would fill branch lists and interact with automatic branches.
- **A snapshot when the server delivers the task.** The checkout could have changed, and a failure would not reach the model as a tool error.
- **Merge the result automatically.** A conflict would leave the coordinator's checkout half changed without a decision of the coordinator.
- **Tell the coordinator to merge or cherry-pick.** Both create commits, and Harness does not commit without a request of the user.
- **Keep task worktrees under the worktree root of the project.** The reclaim of thread worktrees would act on checkouts whose commits no branch holds.

## Consequences

Parallel workers can change the same files without affecting each other, and the coordinator decides what to apply.

Isolation is not a sandbox. A worker can still change the coordinator's checkout through an absolute path, and it shares the refs, stash, and configuration of the repository.

Ignored files, such as installed dependencies and `.env`, are absent from the worktree, so a worker may have to install dependencies before it can run tests. Removing a worktree also removes the ignored files that the worker created.

A command can repeat changes that the coordinator already has. This happens after a stop, after Cancel, and when the server stops between the recording of a reply and the update of the last reported result. `git apply` then rejects the whole patch. In a file with repeated lines it can instead succeed and insert lines twice. The reply lists the earlier changes and tells the coordinator not to run the command unchanged if it already applied any of them.

`git apply` can stop after it changed some files, for example when an ignored file keeps a directory that the patch replaces. `git apply --check` does not detect this, so the reply asks the coordinator to check `git status`.

On a case-insensitive file system, `git apply` rejects a result that renames a file only by letter case, and changes nothing. The coordinator must rename the file itself.

Every untracked file that is not ignored, which can include secrets, becomes a Git object under `refs/harness` through a snapshot, a result, or a save before removal. Harness never deletes these refs, so Git keeps the objects, and `git push --mirror` would publish them.

Thread deletion keeps the refs. The deletion confirmation of [ADR-0058](0058-bind-deletion-to-reviewed-work.md) does not list them or the worker results that the user never applied. `git for-each-ref refs/harness` lists them.

Git hooks and filters can run while Harness adds, updates, or reads these worktrees. A `post-checkout` hook that fails is logged and the worktree is used. Tracked files and the files that a worker creates have no size limit. A change that is marked `assume-unchanged` is not in the snapshot.

The snapshot runs while the loop holds its input gate, so Stop and input wait for it in a large repository.

A build that predates this decision ignores `isolation`. After a rollback, a pending isolated task runs in the coordinator's checkout. After the next upgrade the server refuses that worker, because its thread is saved with the coordinator's directory.

The CLI offers no delegation. It leaves the reply of an isolated task for the server to collect.

## References

- [`packages/agent-loop/src/task-checkouts.ts`](../../../packages/agent-loop/src/task-checkouts.ts) is the port.
- [`apps/server/src/task-snapshot.ts`](../../../apps/server/src/task-snapshot.ts) builds snapshots and results.
- [`apps/server/src/task-worktrees.ts`](../../../apps/server/src/task-worktrees.ts) owns the worktrees.
- [`apps/server/src/task-allocation.ts`](../../../apps/server/src/task-allocation.ts) creates and verifies them.
- [`apps/server/src/task-start.ts`](../../../apps/server/src/task-start.ts) bounds the start of a task.
- [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md) and [ADR-0102](0102-stop-workers-and-resume-on-each-reply.md).
