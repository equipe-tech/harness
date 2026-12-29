# ADR-0104: Recover workspaces from verified checkouts

**Date:** 2026-12-23

**Status:** Accepted. [ADR-0132](0132-retire-settled-branches.md) amends the cleanup of archived checkouts without a recorded identity.

**Amends:** [ADR-0037](0037-archive-threads-and-reclaim-their-worktrees.md) on when to reclaim, and how to preserve local changes.

## Context

An active thread can lose its working directory outside Harness. A branch name can survive the loss, move to another checkout or be reused for unrelated work. Archive records describe only removals the server initiated. Treating a missing folder as an invalid model setting gives the user neither a diagnosis nor a recovery path.

## Decision

The server verifies the checkout separately from the model before executing a saved thread. It repairs a missing managed checkout automatically only when the original ownership and local branch history agree. It leaves ambiguous choices to the user.

1. The catalog keeps verified checkout observations separate from automatic branch ownership and reclaim records. A user-selected branch does not become an automatic branch.
2. Execution serializes recovery by path. The server checks the linked Git metadata, branch token, log and ancestry. It does not run a global prune, fetch or switch to a fallback branch.
3. The maintenance RPCs bind a repair to the report the user reviewed. An explicit fetch targets only the named branch on a single configured remote. It requires a second review before creating a checkout. A commit or remote-tracking choice produces a detached checkout. A verified move updates the coordinator and workers in one transaction. No repair submits input.
4. The server applies a persisted retention policy to archived worktrees. The default is immediate reclaim of eligible clean worktrees. Manual reclaim requires a matching revision. Missing paths and orphans are not cleanup targets.
5. Snapshotting is opt-in. A temporary index captures ordinary tracked and untracked changes. An owner-only bare repository outside the project retains the verified commit and original files. A mirror of the project cannot publish these snapshots. Reclaim records the ref before moving any file, rejects conflicting changes, and uses a non-forced Git removal. Activation follows restoration. Unverifiable work stays on disk.

## Alternatives considered

- **Recreate from the current project branch.** The thread could execute against unrelated code.
- **Treat every missing path as a reclaim.** External removal provides neither a trusted commit nor evidence that local edits were saved.
- **Periodically repair all worktrees.** This could recreate archived work or write to a disconnected volume. Periodic maintenance only considers archived worktrees for retention.

## Consequences

Restoration can recover committed work without replaying a message or answer. The server cannot recover uncommitted files removed externally unless an independent copy exists. Expired Git history can require manual recovery. Remote-tracking refs reflect the last local fetch. Snapshot refs and transferred originals remain local after restoration and can consume space. Ignored files are not part of the snapshot.

## References

- [Automatic branch ownership](0055-manage-automatic-worktree-branches.md)
- [Checkout repair](../../../apps/server/src/checkout-repair.ts)
- [Worktree storage](../../../apps/server/src/worktree-storage.ts)
- [Storage catalog](../../../packages/thread-runtime/src/thread-storage.ts)
