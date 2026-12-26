# ADR-0105: Track pull requests beside the thread history

**Date:** 2026-12-22

**Status:** Accepted

## Context

A thread that works in a worktree usually ends in a pull request. Harness did not know that pull request. A person left the app to read its checks, reviews and conflicts, to see where it sits in a stack, and to merge it. [ADR-0054](0054-preview-github-links-through-the-gh-cli.md) reads one GitHub item when a person hovers a link and stores nothing.

GitHub returns the pull requests of several branches, with their checks, reviews and stack, in one GraphQL request. The state changes outside Harness, so it needs repeated reads. The thread history, the [change journal](0099-derive-the-workspace-cursor-from-the-journal.md) and the workspace stream carry every run, and their cost matters to every thread.

A pull request alone does not say whether it can merge. In a stack, a clean pull request can wait for a conflict in a layer below it. The combined check state that GitHub reports can also be a failure because of a cancelled run that a later run replaced.

## Decision

The server tracks the pull requests of each thread in its own tables, reads them on its own schedule and publishes them on their own streams. The agent loop, the thread history and the workspace snapshot do not change.

1. The branch that the thread checkout has selected links its pull request. The match uses the branch that Git pushes to and the owner of the head repository, so a branch that only tracks another one does not get its pull request. A thread on the default branch gets no automatic link. When several threads share the project folder, only a thread that ran while the branch was selected gets the link. A person can also link a pull request by its number or URL. Unlinking keeps a record, so the branch match does not add the same pull request again.
2. A merged or closed pull request links automatically only when it was linked while open or its head is the current commit of the branch. A reused branch name therefore does not bring back an old pull request.
3. A stack comes from GitHub when the repository has one. Otherwise the server infers a chain in which the base of one pull request is the head branch of another. Layers always run from the base to the top.
4. The server reduces checks by name and keeps the latest run of each. A pull request needs attention for a conflict, a failed check, requested changes, an unresolved review thread, or an open layer below that needs attention.
5. One synchronizer groups reads by repository. It reads every 30 seconds while checks run or a client watches the panel, every 2 minutes after recent activity and every 10 minutes otherwise. It does not poll merged or closed pull requests, archived threads, or branches that were never pushed. A failure keeps the last state, reports the reason and backs off.
6. The sidebar reads one stream of badges. The panel of the selected thread reads a second stream with the changes in the checkout, the checks and the stack. The server reads the checkout status only while a client watches that panel.
7. The agent commits, pushes, creates pull requests, fixes checks, answers reviews and rebases stacks. The app sends that request as an ordinary user message when the thread is idle and its composer is empty. Otherwise it adds the text to the composer. The text names pull requests by number and repository, and names branches. It carries no title, comment body, check name or link from GitHub, so the agent reads those with `gh`.
8. The server marks a pull request as ready and merges it. A merge names the base branch, the head commit and the queue or direct merge that the person confirmed. The server reads the pull request again and refuses when any of them changed, or when GitHub reports it as blocked or behind and no merge queue applies. The write carries the head commit, so GitHub refuses a head that moved after that read. GitHub accepts no expected base, so a pull request that someone retargets between the read and the write lands in the new base. A pull request in a GitHub stack merges with every open layer below it in one GitHub operation, and GitHub checks only the head of the named pull request. When more than one open layer would land, the server therefore refuses and the panel links to GitHub. A stack with one open layer merges through the asynchronous endpoint that GitHub requires for stacks. A layer that someone adds or reopens below it between the read and the write also lands. Marking as ready and merging each take one token from the GitHub CLI and use it for their reads, their write and the polling of a stack merge, so an account switch cannot split one operation. The server never bypasses repository rules. When the base branch requires a merge queue, the request adds the pull request to the queue. A confirmation for the queue never becomes a direct merge, or the reverse, and the GitHub stack request names the confirmed action.
9. A thread can start in a worktree on an existing branch, local or remote. Opening a layer goes to the thread that has its branch, or offers a new thread there. It never switches the branch of the current thread.
10. After every linked pull request ends and one merged, the panel offers to archive the thread. It never archives by itself.

## Invariants

- No provider request, tool definition, system prompt or thread event depends on pull request state.
- A pull request read never holds a run lock, a thread lock or a database transaction.
- A failed or slow GitHub read never delays a thread, the sidebar or the panel's local content.
- The server sends no merge unless a fresh read matches the base branch and the head commit that the person saw. GitHub enforces the head at the write, not the base.
- The server sends no merge when its last read shows that more than one open layer would land.
- Reading the state of a checkout never takes a Git lock or rewrites the index.

## Rollout

The server creates the tables when it starts. An older version ignores them. A thread start that is still pending with the new checkout choice cannot be read by an older version.

## Alternatives considered

- **Add the state to the thread row and the change journal.** Every change would advance the workspace cursor, pass through the projection cache and require a new journal source. A remote system would then add load to the path that every run uses.
- **Record pull request events in the thread history.** The model context would grow with state that changes without the thread, and replay would depend on a remote system.
- **Commit, push and create pull requests from the server.** A direct button is faster. It can collide with a command that the agent runs in the same checkout, and the agent already knows what changed.
- **Merge each layer with a separate request.** GitHub would retarget and rerun checks between requests, and a failure would leave part of the stack merged.
- **Use webhooks.** They need a public endpoint or a hosted service.

## Consequences

Pull request state needs the GitHub CLI and its login on the server machine, and only `github.com` is supported. The state can be as old as the read interval. An inferred stack merges one pull request at a time. A GitHub stack with several open layers is merged on GitHub. A retarget, or a layer opened below, in the moment between the last read and the write goes undetected.

The agent does not wake by itself when a check fails or a review arrives. That automation, line-by-line review and a list of all pull requests need later decisions.

## References

- [ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md), [ADR-0037](0037-archive-threads-and-reclaim-their-worktrees.md), [ADR-0045](0045-clone-github-repositories-through-the-gh-cli.md), [ADR-0055](0055-manage-automatic-worktree-branches.md)
- [Contract](../../../packages/contracts/src/pull-request.ts)
- [GitHub reads and writes](../../../apps/server/src/github-pull-requests.ts)
- [Pull request service](../../../apps/server/src/pull-requests.ts)
- [T3 Code at `fb88a6e`](https://github.com/pingdotgg/t3code/tree/fb88a6e901125c25f3f35ad2a15c25656ef3d597) (MIT) and [Paradev at `78569db`](https://github.com/ParadevAI/Paradev/tree/78569db302cef03221bc946555f13668ea7da999) (MIT): links that survive an unlink, native and inferred stacks, tiered reads, one action per state, and head checks before a merge. No source code was copied.

## Notes

- 2026-12-24: [ADR-0108](0108-complete-and-snooze-threads-without-archiving-them.md) uses saved observations for optional thread completion. A sweep can request a missing merge time for a manual link without resuming regular polling of ended pull requests. Completion never archives the thread.
- 2026-12-25: [ADR-0116](0116-show-one-record-and-status-per-pull-request.md) makes the saved observation the record that every view shows, and adds reads after commands that change a pull request.
