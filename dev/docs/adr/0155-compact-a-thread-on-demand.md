# ADR-0155: Compact a thread on demand

**Date:** 2027-01-02

**Status:** Accepted

**Extends:** [ADR-0013](0013-compact-the-history-without-a-model-request.md), and [ADR-0131](0131-ask-beside-a-running-thread-in-a-side-chat.md) for side chats

## Context

The loop compacts only when a request reaches the trigger of the compaction window. A user who starts a new topic in a long thread pays for the old context until then.

T3 Code has `/compact`. It sends the command as a user message in its own run, and the provider summarizes its native session. Harness compiles the summary itself, without a model request, and treats a provider session as a cache ([ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md)).

## Decision

`CompactThread` asks the server to compact one thread or side chat. The server decides the result, and the history records it.

1. The request carries a compaction ID that the client creates. A repeated request with that ID returns the saved result.
2. The loop plans with the same compaction planner as an automatic compaction and records the same `HistoryCompacted` or `InheritedHistoryCompacted` event. The reason is `Requested`. It keeps only the last response and the inputs of the last run. The trigger and the summary do not change.
3. `CompactionRequested` and `CompactionEnded` surround that event. An idle thread saves all of them in one append, so a restart never leaves half a compaction.
4. The next model request reads the summary. A provider session that holds the old context is no prefix of that request, so the provider rebuilds it under ADR-0011.

| State of the thread | Result |
| --- | --- |
| Idle, or paused by a limit or an error | The loop compacts at once. |
| A run is live, waits for workers, or was interrupted by a restart | `Queued`. The loop compacts in the append that ends the run. |
| A run waits for an answer | `WaitingForAnswer`. The history does not change. |
| A compaction is already queued | `Queued`. The two requests share one compaction. |
| The summary would not make the context smaller | `NothingToCompact` |
| The user stops the run first | The queued compaction ends as `Stopped`. |
| The inherited history cannot be read | `Failed`. The run still ends normally. |

5. Workers and archived threads refuse the request.
6. A usage limit pause keeps its scheduled resume, because these events do not resume the run.
7. A client announces the new events with the `x-harness-compactions` header. Without it, the server shows the result as a message and leaves out the live events.

## Alternatives considered

- **Send `/compact` as a message in its own run, as T3 Code does.** A run makes a model request and appears in the model context. Our compaction needs neither.
- **Interrupt the live run.** The user asked to shrink the context, not to lose the response.
- **Compact between two responses of a live run.** The run would lose the tool results that it is working with.

## Consequences

- A run that was interrupted and never continues keeps its compaction queued until the user continues or stops it.
- A queued compaction stays queued when its run pauses. A second request during the pause compacts at once.
- `/compact` takes no instructions, because no model writes the summary. Text after the command makes it an ordinary message.

## References

- [T3 Code at `4f198a3`](https://github.com/pingdotgg/t3code/tree/4f198a36d7e267ad41c2972737eb818e72044c96) (MIT): eligibility, queueing behind a run and the result labels. No source code was copied.
