# ADR-0132: Retire settled branches

**Date:** 2026-12-28

**Status:** Accepted

**Amends:** [ADR-0055](0055-manage-automatic-worktree-branches.md) on which branches archive keeps, and [ADR-0104](0104-recover-workspaces-from-verified-checkouts.md) on archived checkouts without a recorded identity.

## Context

Archive removed a branch only if it never moved. Almost every finished task has commits, so its local branch stayed after the pull request was merged and GitHub deleted the remote branch. Agents also create branches with Git that no thread record names. One repository reached 274 local branches with 7 active threads, and 259 of those branches were already in the default branch.

ADR-0055 rejected deleting merged branches because one can still belong to a user or another thread, and because Git can collect an unreachable commit before unarchive. A private ref answers the second reason. The conditions below limit the first.

## Decision

The server retires a settled branch. It replaces the local branch with a private ref, `refs/harness/retired/<branch>/<commit>`, that keeps the commit and the name without listing a branch.

1. When archive removes a worktree, the server retires its branch. The branch must be merged as item 3 defines, or belong to a pull request that is linked to the thread and not dismissed. For a pull request, the tip must be a head that Harness observed on it, under any branch name, or a remote-tracking ref must contain the tip of the branch with the same name. Commits that only the local branch has therefore keep it.
2. A default branch, a branch in another checkout, a branch whose archive needed a snapshot and a branch that another thread worktree reserves stay. A thread worktree reserves the branch it records until archive reclaims it without a snapshot.
3. After the retention check, at startup and hourly, the server retires merged branches in each project that has Harness worktrees. The default branch of the only remote with a known default must contain the tip outside its first-parent history. A branch without commits of its own therefore stays. So does a branch in a checkout, a reserved branch, and a branch with a remote-tracking ref of the same name.
4. The sweep requires the project directory to have the identity that the catalog saved when a run first used it. Its Git directory must register every thread worktree that exists on disk and have a commit that the catalog saved for one of them. The sweep scans without the worktree lock. It then checks the policy, the directory, the reservations and the checkouts again under the lock.
5. One Git transaction creates the private ref and deletes the branch only at the expected commit. If a batch fails, the server retires each branch separately, so a branch that moved stays and does not block the others. These writes do not run Git hooks.
6. Unarchive recreates the branch at the saved commit. An interrupted attempt continues on the next one. If another task took the name, or a longer or shorter name blocks it, unarchive restores the checkout detached at that commit and leaves the other branch alone.
7. The server removes a private ref after the unarchive commits or the thread is permanently deleted. It does so only if no other reclaim record names the same branch and commit, and another branch, remote-tracking ref or tag has the commit.
8. The `Keep` retention policy turns off retirement, also when the user cleans a worktree manually.
9. An archived thread can lack a checkout identity because an older build archived it. Reclaim then requires that the directory and its Git registration were created before the archive, and that Git registered the checkout under the name of its directory. An archive that cannot read the checkout now records that, and reclaim never takes such a worktree. All other checks still apply.

## Alternatives considered

- **Delete the branch without a private ref.** Unarchive would restore a detached checkout, and a squash merge would leave the commits unreachable.
- **Retire every pushed branch.** A pushed branch without a pull request can be work that nobody reviewed yet.
- **Retire only at archive.** Branches that an agent created beside the one of its thread would stay.
- **Ask GitHub about each branch in the sweep.** The sweep must work offline and in projects without GitHub.

## Consequences

The branch list shows open work. The upstream configuration of a retired branch stays, so a restored branch pushes to the same place. Its reflog is lost.

A merged branch that a user created by hand in such a project is retired too. `git for-each-ref refs/harness/retired` lists it, and `git branch <name> <commit>` brings it back. The private refs of swept branches stay, and `git push --mirror` would publish them.

A repository that squashes or rebases does not contain the original commits, so only item 1 applies there. The sweep reads local refs and never fetches, so a remote branch that GitHub deleted counts until a fetch prunes it.

Saved directory identities do not follow a project folder that was deleted and cloned again. The sweep skips such a project, and one where Git lost the registration of a thread worktree that is still on disk. The catalog saves the identity of a project only after a run used it, so the sweep also skips a project before its first run.

## References

- [Branch retirement](../../../apps/server/src/retired-branch.ts)
- [Hourly sweep](../../../apps/server/src/branch-sweep.ts)
- [Worktree storage](../../../apps/server/src/worktree-storage.ts)
- [Checkout inspection](../../../apps/server/src/worktree-storage-inspection.ts)
