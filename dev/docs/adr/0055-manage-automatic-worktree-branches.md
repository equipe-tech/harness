# ADR-0055: Manage automatic worktree branches

**Date:** 2026-12-11

**Status:** Accepted. The naming order in item 1 is superseded by [ADR-0060](0060-name-automatic-branches-after-input-submission.md). [ADR-0132](0132-retire-settled-branches.md) amends which branches archive keeps.

## Context

A new worktree needs a branch before the coordinator has investigated the task. Creating another branch after investigation leaves the first name in the project. Reclaim and deletion previously kept every branch, including those that never moved.

## Decision

The server owns the lifecycle of an automatic branch. The coordinator can refine its name in place. This amends only the branch retention and restoration rules of [ADR-0037](0037-archive-threads-and-reclaim-their-worktrees.md) and [ADR-0038](0038-delete-threads-permanently.md).

1. For a new worktree without a manual name, ask the naming model for a short English branch name. If there is no usable suggestion, use a short hash of the input ID under `harness/`. The catalog saves the project, path, coordinator, branch name, initial commit and allocation token with the new thread. It does not infer ownership for older threads.
2. The system prompt tells the coordinator to reuse that branch. The server tool `rename_branch` validates the requested name, the caller and the current linked checkout under the worktree lock. It runs `git branch -m` without force and records the new name. A refusal is not permission to create another branch.
3. Rename and removal require a direct ref at the initial commit, the allocation token in the reflog and no subsequent entries except renames. A branch configuration, an upstream or a matching remote-tracking ref blocks the operation. These checks use local Git data, not network requests.
4. After removing a clean worktree, check that no other checkout uses the branch. Archive replaces the branch with a private ref under `refs/harness/reclaimed/` in one Git transaction that checks the old tip. This keeps the commit reachable without listing the branch. Unarchive recreates a branch at that commit, chooses another name on collision, restores the checkout and releases the private ref.
5. Permanent deletion removes an unused branch or a private ref only when another branch, remote-tracking ref or tag retains the commit. Deletion with confirmed worktree losses keeps the branch. The server never sweeps old branches by prefix.

## Alternatives considered

- **Ask the model for a final name before starting.** A greeting or a request to investigate can precede the actual task.
- **Delete every merged branch on archive.** A merged branch can still belong to a user or another thread.
- **Store just the initial commit ID.** Git can collect an unreachable commit before unarchive.

## Consequences

Automatic branch naming no longer has a mode setting. Manual names and existing checkouts remain outside automatic management. Git and SQLite do not share a transaction. If the recorded name or token no longer matches Git, the server leaves the branch alone. Shell access still lets a user or agent change Git directly.

## References

- [Worktree allocation](../../../apps/server/src/worktree-allocation.ts)
- [Branch rename](../../../apps/server/src/rename-branch.ts)
- [Automatic branch lifecycle](../../../apps/server/src/automatic-branch.ts)
- [Thread branch ownership](../../../packages/thread-runtime/src/thread-branches.ts)
