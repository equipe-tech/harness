# ADR-0140: Follow the worktree an agent creates

**Date:** 2026-12-31

**Status:** Accepted

**Amends:** [ADR-0104](0104-recover-workspaces-from-verified-checkouts.md) on when the server moves a thread to another checkout.

## Context

A thread that starts in the main checkout keeps that directory. Its agent can run `git worktree add` and do all its work in the new worktree. The Environment panel, the branch, the pull request link and the next run then still use the main checkout.

The runtime binds the working directory for a whole run, so the directory cannot change while the agent works. A thread in a worktree outside `~/.harness/worktrees` also cannot run after that worktree is removed, because checkout recovery restores only managed folders.

## Decision

After a run ends, the server moves the thread to the one worktree that the agent of the thread created. If that worktree is later removed, the server returns the thread to the main checkout.

1. The evidence is a command of this thread that succeeded and whose text contains `git worktree add`. The server reads the command, its times and its exit code from the committed tool events. This includes a command that yields and ends in a later poll, and a background command that ends while a run is open. A background command that ends after the run also counts, before the run that it resumes. The evidence stays in memory. A restart loses it, and the thread then stays where it is. The server drops evidence that matches no worktree, so later runs do not check it again.
2. A worktree matches a command when Git registered it between the start and the end of that command and its path agrees. An absolute path must be equal. For a path that starts with a variable, `~` or a relative segment, the known tail must agree. If no part of the path is known, the branch name must agree. A command that names neither a known path nor a known branch never selects a worktree, but its worktree still counts as another candidate.
3. Only an active coordinator in the main checkout of its project moves. A worker or a side chat never moves on its own. One that shares the directory of its coordinator moves with it. An isolated worker stays in its own worktree.
4. The worktree must be in `git worktree list` of the project with a branch checked out. A detached, locked, prunable or temporary worktree does not qualify, and neither does one that another thread uses or reserves. With more than one candidate the server does nothing, because the agent is splitting work.
5. The server checks this before and after each run, outside the run. It holds the exclusive worktree lock, the turn and the ownership of the thread, its workers and its side chats, and a reservation of the destination. If one of them is busy, it tries again around the next run of any of them. Background commands and watches do not block the move. They keep the directory in which they started.
6. One transaction checks again that no run is open, that the thread is active and still in the main checkout, and that the destination is free. It then moves the family and records the thread and path in `followed_worktrees`. A final Git check inside the transaction can still roll it back.
7. A recorded pair is never followed again, also after a restart.
8. The server returns the thread to the main checkout only if this feature moved it, the path is missing on disk, and Git no longer lists the worktree. A missing worktree that Git still lists can be on an unmounted volume, so checkout recovery keeps that case. The same applies when the main checkout is missing or was replaced.
9. The branch belongs to the user or the agent. The server records no automatic branch ownership and never renames the branch.
10. A failure is logged and never fails the run. A move wakes the watchers of the thread and of the workspace and requests a pull request check.

## Alternatives considered

- **Extend the reconnect transaction of ADR-0104.** Reconnect gives a new address to the same worktree, so it moves the branch ownership and the saved revision, and refuses when another thread uses the old path. Here the thread leaves a shared main checkout, and those records must stay with their directories.
- **Read the evidence from saved history after a restart.** An old command could select a worktree that someone else created later at the same path.
- **Ask the agent to report its worktree with a tool.** Agents that use plain Git would still leave the thread behind.
- **Wait for background commands to end.** A development server would hold the thread in the main checkout for as long as it runs.
- **Follow the most recent of several worktrees.** The choice would be a guess when an agent prepares one worktree per task.

## Consequences

Archive and deletion never remove a followed worktree outside the managed folder of the project, so its files stay. The user removes it with Git. File previews, mentions and new chats accept it as a checkout of the project.

A followed worktree inside `~/.harness/worktrees/<project>/` also stays after archive, scheduled cleanup and deletion. The match rests on the text and the time of a command, which is not proof enough to delete files. The user can remove an archived one in the storage settings. The branch and its unpushed commits stay. As for every branch, [ADR-0132](0132-retire-settled-branches.md) can later replace a settled branch with a private ref that keeps its commits.

A worktree whose path and branch both come from variables is not followed. Neither is one from a command that ended with an error after it created the worktree, or on a file system that does not report creation times.

A paused run keeps its directory. If the worktree disappears during the pause, the user must stop that run before the thread can return.

The next run starts in another directory without a message to the agent. Relative paths from earlier turns can then point elsewhere.

## References

- [Command parsing](../../../apps/server/src/worktree-additions.ts)
- [Command evidence](../../../apps/server/src/worktree-commands.ts)
- [Git checks](../../../apps/server/src/worktree-following.ts)
- [Locks around a run](../../../apps/server/src/checkout-settlement.ts)
- [Catalog transaction](../../../packages/thread-runtime/src/followed-worktrees.ts)
- [Recover workspaces from verified checkouts](0104-recover-workspaces-from-verified-checkouts.md)
