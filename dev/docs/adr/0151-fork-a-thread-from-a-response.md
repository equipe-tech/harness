# ADR-0151: Fork a thread from a response

**Date:** 2027-01-01

**Status:** Accepted

**Amends:** items 3 and 15 of [ADR-0131](0131-ask-beside-a-running-thread-in-a-side-chat.md) for threads that are not side chats

## Context

A user who wants to try another direction from an earlier answer has to start a new chat and explain the conversation again. T3 Code solves this with "Fork from this response" and `/fork`. Its server checks that the chosen run has settled, creates an ordinary thread with the settings of the source, and transfers the conversation through a native provider fork or a portable handoff.

Harness owns the history ([ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md)). A side chat already reads the history of its parent up to a fixed sequence, and a side chat that was opened as a thread keeps that inheritance.

## Decision

1. A fork is an ordinary thread that inherits history through `inherited_from` and `inherited_through`. No event is copied and no conversation is forked at the provider.
2. The client names a response by its thread and sequence. [`responseForkPoint`](../../../packages/agent-loop/src/fork-point.ts) maps it to the end of its run. Only the last assistant text of a run that completed, failed or was cancelled has a fork point. A working, waiting or paused run has none, because its tool calls are still open.
3. The server validates the point against the history that the source thread can see. A response from an inherited part is valid only through the link that leads to it. The new thread then inherits from the thread that owns the response, as if the user had forked there.
4. A request without a response forks the inherited conversation itself. `/fork` sends it in a thread that has no settled response of its own.
5. The fork takes the checkout, project, system prompt, model, thinking level, speed, account and group of the source. It does not take the pin, archive state, lifecycle state, read position, linked pull requests or queued input. Workers, side chats and archived threads cannot be forked.
6. The client creates the thread ID. A repeated `ForkThread` with the same ID and the same point returns the same thread, and another point is refused. The client repeats a request without a reply with the same ID. The server also refuses an ID that a thread still names in `inherited_from`.
7. `fork_title` holds the title "X fork" and marks the row as a fork. A title from the user or from naming comes first, then the title derived from the first message, then `fork_title`.
8. The request note of a fork says that the user forked the thread and that the checkout is as it is now, not as it was at the response.
9. A fork names the source as the thread whose prompt prefix it repeats, as a side chat does.
10. The timeline of the fork starts with the inherited conversation and a line that links to the source. `GetInheritedConversation` projects it on demand from the histories it belongs to, limited to the 16 latest prompts. The entries stay outside `ThreadDetail.timeline`, because their sequences belong to other threads. A thread opened from a side chat shows its inherited conversation in the same way.
11. Archive of the source does not change a fork. Deletion follows item 17 of ADR-0131. After it, the fork keeps the summary for its model and shows that the source was deleted.

## Invariants

- A client can never choose a sequence that is not the end of a settled response.
- A retry never creates a second fork.
- A fork never changes its source.

## Contract

The server marks an assistant message with `forkable` in the timeline. An older server never sends it, so the client offers no fork there. An older client ignores it and lists a fork as an ordinary thread. No header is necessary.

## Alternatives considered

- **A native provider fork, as in T3 Code.** ADR-0131 records the failures, and it ties the fork to one provider.
- **Copy the events of the source.** Tasks, waits, usage and search would count the history twice.
- **Send a sequence as the fork point.** A client could then choose a place inside a tool call.
- **Put inherited entries in the timeline of the fork.** Read position, edits, prompts and attachments identify an entry by the thread and its own sequence.

## Consequences

- A fork shares the checkout with its source, so both can change the same files. A fork into a new worktree needs a separate decision.
- Linked pull requests stay with the source.
- `responseForkPoint` is the one place that maps a message to a fork point, so a later rewind can use it.

## References

- [ADR-0131](0131-ask-beside-a-running-thread-in-a-side-chat.md)
- [Fork tests](../../../apps/server/src/thread-forks.test.ts)
- [T3 Code `ThreadForkService.ts` at `4f198a3`](https://github.com/pingdotgg/t3code/blob/4f198a36d7e267ad41c2972737eb818e72044c96/apps/server/src/orchestration-v2/ThreadForkService.ts)
