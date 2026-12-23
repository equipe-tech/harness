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
2. The snapshot holds the tracked, staged, and untracked content of the checkout, without ignored files. It is built in a copy of the index, so the index, `HEAD`, stash, files, and configuration of the coordinator do not change. It is refused outside a Git working tree, with unmerged files, with submodules or nested repositories, and with more than 4096 untracked files or 128 MiB of them.
3. Snapshots and results are commits under `refs/harness/tasks/<worker>/<task>/base` and `result`. They are never branches. Each ref is created once.
4. The server keeps one row per isolated worker in `task_worktrees` and writes it before it adds the worktree, under `~/.harness/task-worktrees/<repository>/<worker>`. The worker's working directory is that worktree, plus the subdirectory of the coordinator. Its system prompt is the coordinator's, with paths into the coordinator's checkout rewritten, and a note about the isolation.
5. A result is saved before `TaskFinished`, for a worker that finished, failed, or was cancelled. The server closes the command sessions of the worker first. The reply starts with the worktree path, the base, the result, up to 50 changed files, and one command that applies the difference to the coordinator's checkout without a commit. A result that cannot be saved is reported in the reply with the path and reason, and the task still finishes. It does not block the worker's next task, whose result then holds those changes too.
6. A task that closes without a reply, through `stop_worker`, Cancel, or a run end, gets its result after the server stopped the worker. The server also saves a missing result before the worker's next task and at startup.
7. `message_worker` keeps the worktree of the worker. The redelegation copies the isolation. The server records its base when it delivers the task, after it saved the result of the previous one, so the next result holds only the changes of that task. The worker does not see changes that the coordinator made after the first snapshot.
8. Archive and deletion save missing results and remove the worktree without `--force`. The refs stay. A later delivery recreates a removed worktree from the last result. New chat does not offer task worktrees.

## Invariants

- A worker whose first delegation was isolated never runs in the coordinator's checkout.
- A task has at most one result commit.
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

Refs accumulate and Harness does not delete them. `git push --mirror` would publish them, with every untracked file that a snapshot holds.

Git hooks and filters can run while Harness adds, updates, or reads these worktrees. A `post-checkout` hook that fails is logged and the worktree is used. Tracked files and the files that a worker creates have no size limit. A change that is marked `assume-unchanged` is not in the snapshot.

The snapshot runs while the loop holds its input gate, so Stop and input wait for it in a large repository.

A build that predates this decision ignores `isolation`. After a rollback, a pending isolated task runs in the coordinator's checkout.

The CLI offers no delegation. It leaves the reply of an isolated task for the server to collect.

## References

- [`packages/agent-loop/src/task-checkouts.ts`](../../../packages/agent-loop/src/task-checkouts.ts) is the port.
- [`apps/server/src/task-snapshot.ts`](../../../apps/server/src/task-snapshot.ts) builds snapshots and results.
- [`apps/server/src/task-worktrees.ts`](../../../apps/server/src/task-worktrees.ts) owns the worktrees.
- [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md) and [ADR-0102](0102-stop-workers-and-resume-on-each-reply.md).
