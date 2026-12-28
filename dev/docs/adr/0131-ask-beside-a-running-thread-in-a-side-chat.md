# ADR-0131: Ask beside a running thread in a side chat

**Date:** 2026-12-28

**Status:** Accepted

**Amends:** the client input rule of [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md) for threads that have a coordinator, and the cache scope of [ADR-0115](0115-repeat-the-live-claude-prefix-on-import.md)

## Context

A user who wants to ask something about a working thread has to interrupt it or open a new chat. A new chat does not have the conversation, so its agent has to search for it.

T3 Code answers this with a side chat, a hidden fork that opens beside the thread. Its issue tracker shows where that design fails:

- The provider owns the conversation, so a fork copies hidden state. A side chat inherited the active goal of its parent and spent ten model requests on one question ([#32439](https://github.com/pingdotgg/t3code/issues/32439)).
- The note that says "you are a side chat" is one message in the history. A compaction dropped it, and the side chat acted as its parent ([#61975](https://github.com/pingdotgg/t3code/issues/61975)).
- A provider could not fork a running conversation, so the side chat started from a short digest ([#29963](https://github.com/pingdotgg/t3code/issues/29963), [#55369](https://github.com/pingdotgg/t3code/issues/55369)).
- A fork got its own cache key at Codex and read almost the whole prompt uncached ([#54349](https://github.com/pingdotgg/t3code/issues/54349)).
- A client that lost a reply forked again and left an empty side chat ([#59558](https://github.com/pingdotgg/t3code/pull/59558)).

Harness owns the history ([ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md)), so it can project the context of a side chat without a fork at the provider.

## Decision

A side chat is a thread that reads the history of its parent up to a fixed sequence and never copies it. It has its own history, runs and composer, and it opens in the panel beside its parent.

### Identity and storage

1. The catalog row of a side chat stores its parent in `coordinator`, as a worker does. Every list that leaves out threads with a coordinator therefore leaves out side chats, and archiving, restoring and deleting the parent includes them.
2. `side_access` holds `ReadOnly` or `Edits` and marks the row as a side chat. Code that means a worker checks that it is null. `side_finished_at` holds the time when the user finished the side chat.
3. `inherited_from` and `inherited_through` name the parent and the last inherited sequence. They never change.
4. A side chat has exactly the working directory, project and system prompt of its parent. Workers and side chats cannot have side chats.
5. The client creates the thread ID and the input ID before it sends the first message. `StartSideChat` creates the row and submits the input. A repeated call with the same IDs returns the same thread. The server refuses an ID that a thread still names in `inherited_from`, also after the parent with that ID was deleted, because the access of item 11 belongs to the thread that had the ID. If the server refuses the first message, it removes the row. If the server stops between the two steps, a repeated call submits the message, or the next start removes the row.

### Inherited context

6. The fork point is the last sequence of the parent when the server creates the side chat. If a response of the parent is still open, the fork point is the sequence before its first item. A response that an account fallback or a restart abandoned is closed, because the next request of the parent includes it.
7. A model request holds the projected context of the parent through the fork point, then a note that states the role of the side chat, then the context of the side chat. The request builds the note each time, so no compaction can remove it. The note says that every message, summary and sequence number above it belongs to the parent, and how to recall them.
8. A tool call of the parent without a result at the fork point gets a temporary result in the request that says it was still running. The operational state of the side chat never contains events of the parent, so the side chat owns no task, wait, question, command session, notice or queued input of the parent.
9. When a run of a side chat accepts input, it records `ParentObserved` with the status and last sequence of the parent. The request shows it as a note at that place in the conversation.
10. When the request passes the compaction trigger, the loop first compacts the inherited part and records `InheritedHistoryCompacted` in the side chat, with sequences of the parent. Later it compacts the events of the side chat with `HistoryCompacted`. The two sequence spaces never mix. The parent does not change.
11. `recall` with `log.thread` set to the parent reads user text, assistant text and tool results of the parent from a side chat, also after the fork point, without a reference and also when project history is private.
    A thread keeps this access to every thread that it inherits from, also indirectly and after item 17, but only through its fork point. A message that the parent queued before the fork point and accepted after it is not part of this access. After the fork point, the sharing rules of the project apply.

### Tools

12. A side chat sends the same tool definitions and system prompt as its parent, because both come before the messages in the provider cache. The tool pipeline refuses the calls that a side chat may not make and says why.
13. `ReadOnly` allows `read`, `search`, `files`, `recall`, `ask`, `exec` and `wait`. `Edits` adds `exec_command`, `write_stdin` and `apply_patch`. A side chat never delegates, coordinates threads, renames a branch, starts a watch or starts a background command.
14. A change of access needs an action of the user. The server refuses it while the side chat has an open run, also when that run waits for an answer or is paused, so a run always keeps the access it began with.

### Cache

15. A model request can name the thread whose prompt prefix it repeats. Codex derives its cache key from that thread, and the Claude import uses the process launches of that thread while the side chat has none.
    Reuse on Claude depends on the model. With Claude Code 2.1.358, Haiku 4.5 adds a line break when it imports a history, so neither a side chat nor a restarted parent repeats the live prefix.

### Lifecycle

16. Finishing a side chat stops its open run and hides it from the open list. The next message reopens it. The server handles finishing and sending one after the other, so a finished side chat never has a run. A client that only resumes a thread does not run a finished side chat, also when it has a queued message.
17. Opening a side chat as a thread clears `coordinator`, `side_access` and `side_finished_at` and keeps the inherited context. The thread then has every tool and its own cache scope. A parent whose history such a thread still reads cannot be deleted before Harness has replaced the inherited part with a summary, which it records with `InheritedHistoryCompacted`. The deletion is refused with `InheritorOpenRun` while a run of such a thread works or waits. A paused run does not block it. Harness releases that run, and the next model request of the run uses the summary. Harness computes the summaries first and records them in the transaction that removes the parent, so a refused deletion records none. If a thread changed after its summary was computed, Harness computes the summary again. The confirmation of a deletion states how many side chats it removes. Only the threads that inherit directly get the summary, and their own side chats find it through them.
18. Archiving or deleting the parent first stops a running side chat. It does not stop a thread that was opened from a side chat in the meantime. If a side chat starts or goes away in the meantime, the archive starts again with the new list.
19. Adding a side chat to the parent puts a thread mention in the draft of the parent. It never sends a message. The mention gives the parent read access as in item 11.

## Invariants

- No event of the parent is copied to, changed by or counted for the side chat.
- The messages of a side chat request start with the messages that its parent sent for the same events, until the first compaction of the inherited part or until images of the side chat push older images of the parent out of the image budget.
- The role note is in every model request of a side chat.
- A side chat never appears in a list of threads, workers or projects as an ordinary thread or a worker.
- A retry of `StartSideChat` never creates a second side chat or a second input.

## Alternatives considered

- **Copy the events of the parent.** The triggers on `thread_events` would create the open tasks and background waits of the parent again, and usage, search and storage would count the history twice.
- **Fork the conversation at the provider.** It brings back the failures in the context section and contradicts ADR-0011.
- **A question without a thread.** It cannot look anything up and needs its own storage, cost and context rules. T3 Code refused this as a second protocol ([#8296](https://github.com/pingdotgg/t3code/pull/8296)).
- **Remove tools from a read-only side chat, as for a read-only worker.** The tool list comes first in the prompt, so the first question would write the whole context to the cache again.
- **A new column for the parent.** Every existing list would show side chats until someone excluded them.

## Consequences

A side chat can start at any time, also in the first run of its parent, and sees complete tool results.
A read-only side chat has no shell. It cannot run tests or `git diff`.
Read-only limits the tools of Harness. It is not an operating system sandbox.
A side chat with edits works in the same checkout as its parent. Patch locks serialize patches to one file but do not prevent conflicting changes.
A side chat on another model reads the inherited context without a cache.
An older build cannot read the new events, and it treats a side chat as a worker. A browser that does not announce side chats does not get them in the workspace list, but still gets changes instead of complete lists if it announces that. A client that does not announce them does not receive the new events when it follows a thread.
Known limit: Harness keeps no record of a deleted side chat. If a client repeats `StartSideChat` after the deletion, because it never got the first reply, the side chat starts again. The user can delete it again.
The summary that a deletion records counts as activity of the opened thread, so the thread shows a new time of last activity although nobody used it.
Releasing a paused run ends the scripts that it kept for a quick Continue, as the end of the hold after five minutes does. The run then reports them as interrupted. Harness checks the deletion again right before the release, but a change after that check can still refuse the deletion and leave those scripts ended.

## References

- [ADR-0014](0014-work-through-code-mode.md), [ADR-0053](0053-cap-the-compaction-window.md), [ADR-0101](0101-give-workers-a-role.md) and [ADR-0107](0107-coordinate-independent-threads-through-requests.md).
- T3 Code side chats: [`thread-sidebar.md` at `b16773e`](https://github.com/pingdotgg/t3code/blob/b16773e682ba4e724caaaf806d060aa6bdf12015/docs/user/thread-sidebar.md#side-chats).
