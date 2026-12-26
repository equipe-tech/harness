# ADR-0119: Watch a pull request through its record

**Date:** 2026-12-26

**Status:** Accepted

**Amends:** [ADR-0117](0117-keep-background-waits-in-the-database.md) with a second watch kind, the read schedule of [ADR-0116](0116-show-one-record-and-status-per-pull-request.md), and the first invariant of [ADR-0105](0105-track-pull-requests-beside-the-thread-history.md)

## Context

An agent that opened a pull request waits for its checks, its merge or its place in the merge queue. It uses `gh pr checks --watch` or a shell loop. Each loop has to handle a head without checks, checks of the head before a push, a pull request that leaves the queue, a requested change, a server restart and an unreachable GitHub. Most loops miss some of them, and each one polls GitHub beside the reads that Harness already makes.

ADR-0116 keeps one record per pull request and one status rule. ADR-0117 keeps a wait in a saved row and left open which state ends the watch of a pull request.

## Decision

`watch` gets the kind `pullRequest`. It judges the record of ADR-0116 and never reads GitHub itself.

### The target

The agent passes a number and, for another repository, its name. Without a number, the target is the one open pull request of the branch that the thread has checked out. That branch read ignores the links of the thread, so a dismissed link does not hide the target. No match or several matches is an error that says what to pass. `start` needs an answer from GitHub and never falls back to a saved record. The pull request does not need a link to the thread, and the watch does not create a manual one, because links decide what the sidebar shows and when a thread completes. The branch read is the same read that the schedule makes. It can therefore record the automatic links of the branch, also when `start` then refuses several matches. A dismissed link stays dismissed.

### The two conditions

| Condition | Ends with success | Ends early |
| --- | --- | --- |
| `checks` | Every check of the head finished and none failed, or the pull request merged | Every check finished and some failed, the pull request closed, or a conflict keeps the checks from starting |
| `merged` | The pull request merged | The pull request closed, left the merge queue, or has a new blocker |

A blocker is a state in which the agent has work to do: a conflict, failed or cancelled checks, a workflow that needs approval, requested changes, unresolved comments, a draft, a layer below that needs work, or a branch behind its base. A required review and repository rules are not blockers, because the agent can only wait for them. A pull request in the queue has no blocker until it leaves the queue.

`start` returns the status and saves the blockers that exist at that moment. The agent knows them, so they end the watch only after they grow, come back, or appear for the checks of a new head. Without this rule, a watch after a fixed review would end at once, because GitHub keeps the requested changes until the next review.

A review has no condition of its own. The record has a review decision and a count of unresolved comments, but not the commit that a review judged, so it cannot say that the current head was reviewed. New requested changes and comments end a `merged` watch.

### When a read counts

1. Only a read that GitHub answered after the watch started, or after the restart that continued it, counts. A read after the deadline does not count either. A merge is final and always counts.
2. A result belongs to one head. A new head starts the judgment again.
3. A head without checks is never finished. Neither is a list of checks that Harness could not read completely. The checks of a commit other than the head are ignored. Jobs with the same name count apart when their app, workflow or event differs.
4. A merge or a close ends the watch at once. Every other end must hold in two reads of the same head that are at least 20 seconds apart, and each kind of blocker is confirmed on its own. A read through a stack above does not count, because it brings no list of checks. This covers a push that GitHub has not processed, a workflow whose next job has not started, and the moment between the end of the queue and the merge.
5. A changed set of checks or of their results starts the confirmation again.
6. The time at which GitHub last removed the pull request from its queue tells that it left. The row keeps the value from the start, so a removal during a restart is not lost.

### The reads

An active watch is an audience for its own pull request. The schedule of ADR-0116 reads it every 30 seconds, also without a connected client, and the reads after a command of the watching thread, or of a checkout of the same repository, include it. The followed records include it too, so the link in the tray needs no read of its own. A watch follows a repository that is renamed. It keeps the GitHub ID of the pull request, so another one that later gets the same name and number never ends it. The other pull requests keep their own schedule, so a read that only a watch needs does not bring them forward. Limits, backoff and grouping by repository apply as before. While GitHub cannot be read, the watch waits. If it times out in that state, the outcome says so.

A saved record is written only when it changed. That write is marked as one that cannot touch a thread history, so it keeps the resident histories of [ADR-0114](0114-scope-thread-authority-to-the-local-server.md).

### The outcome

The outcome holds the reason, the pull request, the condition, the head that was judged, the status, and the number and names of failed checks. It keeps at most 20 names of 120 characters. The follow-up note has only values that Harness validates: the repository, the number, the head, the reason and the status. Names of checks come from GitHub, so the results of `start` and `list` leave them out too, and the agent reads them through `output`.

## The exception

ADR-0105 says that no provider request, tool result or thread event depends on the state of a pull request. That rule keeps the model context from growing with changes that the thread did not cause, and keeps replay independent of a remote system.

There is one exception. When an agent starts a watch, the state of that pull request enters the history through the results of `watch` and once as the outcome. Both are bounded and saved as ordinary events, so replay reads the history and never GitHub. A pull request that no agent watches still changes nothing in a thread.

## Invariants

- A watch adds no request to GitHub outside the schedule, except the one lookup of `start`.
- An unread, stale or missing state never ends a watch with success.
- One watch causes at most one accepted follow-up, as in ADR-0117.

## Alternatives considered

- **Link the pull request to the thread.** A coordinator that watches the work of another thread would show it as its own, and could complete when it merges.
- **End `merged` for every blocker.** The agent would wake again for a state that it already handled.
- **One condition for any change.** T3 Code wakes its agent for each comment and check, with a limit against loops. ADR-0117 allows one wake per watch.
- **Remember in memory that the pull request was queued.** A restart or a short stay between two reads would hide the removal.
- **End after some minutes without checks.** Harness cannot tell a slow repository from one without checks. The timeout ends the watch, and the outcome says that no check ran.

## Consequences

A success arrives up to one read later than on GitHub. A repository without checks, or a head with more checks than the five pages that Harness reads, holds a `checks` watch until its timeout. After a restart, a blocker that went away and came back while no read saw the change counts as known.

An older build cannot read a row of this kind and does not continue any saved watch while one exists. It can read the histories, because the outcome uses an optional field.

## References

- [Judgment](../../../apps/server/src/pull-request-judgment.ts), [wait](../../../apps/server/src/pull-request-wait.ts) and [target and audience](../../../apps/server/src/pull-request-feed.ts)
- [Watch tests](../../../apps/server/src/pull-request-wait.test.ts)
- [T3 Code at `64a13e6`](https://github.com/pingdotgg/t3code/tree/64a13e6e37f9916e423aa721ce6ff74c83da126b) (MIT): the two conditions, checks that belong to one head, and the removal event of the merge queue. No source code was copied.
