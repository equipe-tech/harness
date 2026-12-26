# ADR-0116: Show one record and one status per pull request

**Date:** 2026-12-25

**Status:** Accepted

**Amends:** Item 5 of [ADR-0105](0105-track-pull-requests-beside-the-thread-history.md) on when the server reads GitHub, and the 2026-12-23 notes of [ADR-0054](0054-preview-github-links-through-the-gh-cli.md) on the state of a reference.

## Context

The sidebar, the title bar, the composer pill, the Overview, the pull request list, its page and links in messages all show the state of a pull request. They could disagree for three reasons.

- **Separate reads.** The page read the pull request directly from GitHub and the server did not keep the answer. A link in a message had its own query, which the browser kept for two minutes. Neither one changed the saved observation that the other places show.
- **Separate rules.** Five functions chose the words and the priority. With unresolved comments and green checks, the pill said "Unresolved comments", the link said "Approved" and the page offered a merge without a warning. A draft with running checks, a workflow that awaits approval and a queued pull request also got different answers.
- **Late reads.** A new remote head or the end of a run requested a read. When the agent ran `gh pr create`, `gh pr merge` or `gh pr ready` in the middle of a run, no place changed until the next scheduled read, up to two minutes later.

## Decision

The saved observation of ADR-0105 is the only record of a followed pull request, and one function turns it into a status. Harness follows a pull request that a thread links and the other layers of its stack.

1. Every read of a followed pull request updates the record: the schedule, a refresh, the page and the read after an action. Each read takes its place in the existing order when it starts, so a slow older read never replaces a newer one. A late page answer returns the record instead of its own older state. When a stack is read, its layers update their own records too, and a stack shows the record of each layer that has one.
2. `pullRequestStatus` in the contracts package chooses one status by a fixed priority: merged or closed, conflict, failed checks, requested changes, unresolved comments, draft, blocked by a layer below, queued, behind, running checks, required review, repository rules, mergeability, ready. Checks that only wait for an approval, or that were only cancelled, have their own status. The browser has one table with the words and the tone of each status.
3. The server sends the status, not its inputs, to the sidebar, the title bar and the pill. These can shorten it to a dot. The page can add a number, a branch name or a next step, but it keeps the priority and the tone. When GitHub cannot be read, every place keeps the last status, and the accessible labels say that it is the last known state.
4. A new stream, `WatchPullRequestStatuses`, sends the badges with a status. `WatchPullRequests` keeps its old shape, so an open tab of an older version still shows its badges. Another new stream, `WatchFollowedPullRequests`, sends the record of each followed pull request, and says when it is only the last known state. A link in a message uses it and makes no query. The separate query remains for issues and for pull requests that Harness does not follow, and it uses the same rule with the facts that it has. When that query or a hover card finds another state for a followed pull request, the server reads the record again, or the stack that holds it.
5. The server reads again after a command that can change a pull request ends. It matches the text of the command: a Git push, a `gh pr` subcommand that writes, or a `gh api` write. It never reads the output. The check runs where every command session ends, so it covers cells, background commands and workers. The directory where the command ran decides its checkout and project, and the thread decides only when no known checkout holds that directory. A push reaches the threads that share the checkout. A pull request command reaches every open pull request of the project, because it can name any of them, and a reopen also reaches the ended ones.
6. The reads after a command start 1 second and 15 seconds after it ends. The second one sees the checks and the mergeability that GitHub computes after the write, so it skips a pull request that already merged or closed. Later commands in the same project restart one shared wait, and rate limits and backoff still apply. With no client connected, the read waits until one connects.

## Invariants

- The invariants of ADR-0105 hold. The trigger runs after the command released its checkout. It adds nothing to the tool result, the thread history or a provider request.
- A command whose text matches by accident costs at most two reads of its project.
- A place that shows a followed pull request never calculates its status from other data.

## Alternatives considered

- **Give the browser one cache that every read updates.** T3 Code does this. Harness already keeps the ordered record on the server, and a browser cache would not reach a second client.
- **Read the output of the command to find the pull request.** The output can be cut, redirected or formatted. The branch match of ADR-0105 already finds the pull request.
- **Poll faster while a run is open.** It spends requests on runs that never touch GitHub and still leaves a delay.
- **Answer the link query from the record.** The link would still keep its answer for two minutes.

## Consequences

An unresolved comment now shows on the page as the status of an otherwise mergeable pull request. The merge button stays, because GitHub accepts that merge. A draft and a branch behind its base also keep their own action beside the review.

A script or an alias that pushes without the words in its command waits for the new remote head, the end of the run or the schedule. A need to restack comes from the local checkout, so only the Overview, the list and the page show it. The hover card of a followed pull request waits for its preview, because the record has no author or opening time.

The commands that end and the record both have a subscription on the server. A later pull request watch for agents can use the record without a new read path.

## References

- [Status rule](../../../packages/contracts/src/pull-request-status.ts) and [its words](../../../apps/web/src/workspace/pull-request-label.ts)
- [Reads](../../../apps/server/src/pull-request-reads.ts), [command trigger](../../../apps/server/src/remote-commands.ts) and [link records](../../../apps/web/src/workspace/components/FollowedPullRequests.ts)
- [T3 Code at `64a13e6`](https://github.com/pingdotgg/t3code/tree/64a13e6e37f9916e423aa721ce6ff74c83da126b) (MIT): one shared observation per pull request where the newest read wins, and a read after agent commands. No source code was copied.
