# ADR-0060: Name automatic branches after input submission

**Date:** 2026-12-12

**Status:** Accepted

**Issue:** [PR #154](https://github.com/equipe-tech/harness/pull/154)

## Context

Harness creates each new worktree on a branch. Waiting for a naming model before placement delays the first input. A suggestion that arrives later can race a coordinator rename, a commit or an archive.

## Decision

Allocate an automatic branch under `harness/` from a short hash of the input ID. After the first submission succeeds, let the server suggest a name in the background. This supersedes only the naming order in item 1 of [ADR-0055](0055-manage-automatic-worktree-branches.md).

1. Record the provisional branch and ownership with the thread. Only a new automatic branch with nonblank input text qualifies for a suggestion. Concurrent creates for the same input ID start at most one suggestion. A repeated create for a saved thread does not restart naming.
2. Under the worktree lock, require the original ownership record, an unarchived owner and the same project and checkout. Archive takes that lock when recording the archive time. Use the same Git checks and `git branch -m` without force as `rename_branch`. A late suggestion cannot replace a coordinator's rename. During these checks and the rename, hold the command launch gate for the thread's checkout. Skip the suggestion if a command launched from that checkout is still running, even if the command chose a different working directory.
3. A successful rename updates the catalog and wakes watchers of every thread that shares the checkout. It does not move the directory. Manual names and reused checkouts never start a suggestion.

## Alternatives considered

- **Wait for a suggestion before placement.** A slow provider delays creation even when the suggestion is unusable.
- **Rename whatever branch the checkout uses when the suggestion arrives.** The user or coordinator may already have chosen another name.

## Consequences

The launch gate is separate from the working directory reservations for branch switches. It does not cover commands launched from another checkout or Git processes started outside Harness. The provisional name can remain indefinitely, including after a server restart. A missing or refused suggestion does not fail the submission. A local branch named `harness` blocks automatic allocation even if the model could suggest another name.

## References

- [Thread creation](../../../apps/server/src/thread-creation.ts) and [worktree allocation](../../../apps/server/src/worktree-allocation.ts)
- [Background naming](../../../apps/server/src/thread-naming.ts) and [shared rename checks](../../../apps/server/src/rename-branch.ts)
- [Command launch gate](../../../packages/tools/src/command-sessions.ts) and [checkout reservations](../../../apps/server/src/checkout-access.ts)
