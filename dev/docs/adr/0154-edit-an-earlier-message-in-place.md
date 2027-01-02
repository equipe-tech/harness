# ADR-0154: Edit an earlier message in place

**Date:** 2027-01-02

**Status:** Accepted

**Amends:** [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) on which events a projection reads

## Context

A user who sees that an earlier message was wrong can only correct it with another message. The wrong turn then stays in every later model request. T3 Code solves this with "Edit from here": it returns the conversation to before a message, puts that message in the composer and keeps or restores the files.

Harness owns an append-only history. Timeline, model requests, compaction, search, recall, tasks and waits all read events by sequence. Side chats and forks inherit a range of another thread by sequence.

## Decision

1. An edit rewinds the thread in place. The server appends `HistoryRewound` with the first removed sequence. No event is changed or deleted. Events from that sequence up to the marker are the removed range.
2. The history reader drops the removed range before any projection runs. The [active history](../../../packages/agent-loop/src/active-history.ts) filters complete reads. The [`thread_rewinds`](../../../packages/agent-loop/src/thread-rewinds.ts) table, filled by a trigger, filters reads that select events in SQL.
3. The marker advances the history revision. Checkpoints, held histories and search indexes from before it are then not reused.
4. The marker, the events that must survive and the edited message commit in [one guarded batch](../../../packages/agent-loop/src/message-replacement.ts). A conversation is never left rewound without its new message.
5. The client names the message and the latest user message that it shows. The server refuses the edit if another message became the latest.
6. Only a user message that started a run can be edited. Messages that joined a run, queued messages, answers and agent messages cannot.
7. A working or waiting run must be stopped first. A run that a limit paused, or that lost its process, is cancelled by the edit. A stopped, failed or completed run needs nothing.
8. The user confirms before the message enters the composer. The confirmation says that files are not restored. Nothing is removed until the user sends. The current draft is set aside and returns after the send or on cancel.
9. Messages that still wait in the queue run after the edited message.
10. Work that the removed range started keeps running, because it acts on files that stay. Its result is not delivered to the thread. Results owed to the kept range still arrive.
11. A side chat or fork keeps what it inherited. It reads its source as it was at the fork point.
12. Side chats allow edits of their own messages. Workers do not take client input.

## Invariants

- No projection, model request, search or recall of the thread returns an event of a removed range.
- The request prefix before the edited message stays byte-identical.
- A repeated edit with the same input ID returns the first receipt and starts no other run.
- An input ID of a removed message never starts a run again.

## Contract

`EditThreadInput` takes the fields of a message and `replaces`. It fails with `Busy` while a run is open and with `InvalidInput` if the message cannot be replaced. An older server does not know the request, so the client asks for an update.

A client announces `x-harness-history-rewinds: 1`. Without it, the server leaves `HistoryRewound` out of the event stream. The timeline needs no new entry.

## Alternatives considered

- **A new thread that inherits up to before the message.** The user would get another thread for each correction, and the reference edits in place. A fork already covers that use.
- **Rewind on confirm, as in T3 Code.** Its two steps exist because files and the provider session are restored in between. Here they would only add a state in which a cancel loses the conversation.
- **Delete the removed events.** Side chats, forks and usage still need them.

## Consequences

- Files and commands stay as they are. Restoring them needs checkpoints and another decision.
- Values that cells saved with `store` stay, because the history does not hold their earlier state.
- The usage of a removed range still counts, because it was spent.
- A title that came from the first message stays after that message is edited.
- An older server cannot decode `HistoryRewound`. A thread with an edit needs this version or a later one.

## References

- [ADR-0131](0131-ask-beside-a-running-thread-in-a-side-chat.md) and [ADR-0151](0151-fork-a-thread-from-a-response.md)
- [Edit tests](../../../apps/server/src/thread-edits.test.ts)
- [T3 Code `useTimelineRewind.ts` at `4f198a3`](https://github.com/pingdotgg/t3code/blob/4f198a36d7e267ad41c2972737eb818e72044c96/apps/web/src/components/chat/useTimelineRewind.ts)
- [T3 Code `CheckpointRollbackService.ts` at `4f198a3`](https://github.com/pingdotgg/t3code/blob/4f198a36d7e267ad41c2972737eb818e72044c96/apps/server/src/orchestration-v2/CheckpointRollbackService.ts)
