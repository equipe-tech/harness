# ADR-0132: Retire settled branches

**Date:** 2026-12-28

**Status:** Accepted

**Amends:** [ADR-0055](0055-manage-automatic-worktree-branches.md) on which branches archive keeps, and [ADR-0104](0104-recover-workspaces-from-verified-checkouts.md) on archived checkouts without a recorded identity.

## Context

Archive removed a branch only if it never moved. Almost every finished task has commits, so its local branch stayed after the pull request was merged and GitHub deleted the remote branch. Agents also create branches with Git that no thread record names. One repository reached 274 local branches with 7 active threads, and 259 of those branches were already in the default branch.

ADR-0055 rejected deleting merged branches because one can still belong to a user or another thread, and because Git can collect an unreachable commit before unarchive. A private ref answers the second reason. The conditions below limit the first.

## Decision

The server retires a settled branch. It replaces the local branch with a private ref, `refs/harness/retired/<branch>/<commit>`, that keeps the commit and the name without listing a branch.

1. When archive removes a worktree, the server retires its branch in one Git transaction that checks the old tip. The branch must have a linked pull request, or be merged as item 3 defines. With a linked pull request, the tip must be a head that Harness observed on it or be contained in a remote-tracking ref. Commits that only the local branch has therefore keep it.
2. A default branch, a branch in another checkout and a branch whose archive needed a snapshot stay.
3. After the retention check, at startup and hourly, the server retires merged branches in each project that has Harness worktrees. The default branch of the only remote with a known default must contain the tip outside its first-parent history. A branch without commits of its own therefore stays. So does a branch in a checkout, a branch with a remote-tracking ref of the same name, and a branch that a thread worktree records, unless archive already reclaimed that worktree without a snapshot.
4. Unarchive recreates the branch at the saved commit and removes the private ref. If another task took the name, it restores the checkout detached at that commit and leaves the other branch alone.
5. The `Keep` retention policy turns off both.
6. Permanent deletion removes the private ref of a reclaimed worktree only when another branch, remote-tracking ref or tag retains the commit.
7. An archived thread can lack a checkout identity because an older build archived it. Reclaim then requires that the directory and its Git registration were created before the archive. All other checks still apply.

## Alternatives considered

- **Delete the branch without a private ref.** Unarchive would restore a detached checkout, and a squash merge would leave the commits unreachable.
- **Retire every pushed branch.** A pushed branch without a pull request can be work that nobody reviewed yet.
- **Retire only at archive.** Branches that an agent created beside the one of its thread would stay.
- **Ask GitHub about each branch in the sweep.** The sweep must work offline and in projects without GitHub.

## Consequences

The branch list shows open work. The upstream configuration of a branch retired at archive stays, so a restored branch pushes to the same place. The hourly sweep removes the configuration with the branch.

A merged branch that a user created by hand in such a project is retired too. `git for-each-ref refs/harness/retired` lists it, and `git branch <name> <commit>` brings it back. The private refs of swept branches stay, and `git push --mirror` would publish them.

A repository that squashes or rebases does not contain the original commits, so only item 1 applies there. The sweep reads local refs and never fetches, so a remote branch that GitHub deleted counts until a fetch prunes it.

## References

- [Branch retirement](../../../apps/server/src/retired-branch.ts)
- [Worktree storage](../../../apps/server/src/worktree-storage.ts)
- [Checkout inspection](../../../apps/server/src/worktree-storage-inspection.ts)
