# ADR-0105: Stage run events between barriers

**Date:** 2026-12-24

**Status:** Proposed

**Changes:** Item 9 of [ADR-0012](0012-run-the-agent-loop-item-by-item.md) and item 2 of [ADR-0071](0071-commit-cell-values-with-success.md)

## Context

[ADR-0012](0012-run-the-agent-loop-item-by-item.md) commits each closed item in its own transaction and waits for it. A short turn with one tool call then waits for the writer worker many times, although most of these events have no effect outside the process until the next provider request or tool.

One process holds the thread lock while a run executes, so it can predict the next sequences. The lock does not cover every writer. An external SQLite connection can still append, edit history or change the schema.

## Decision

A run that owns its thread stages its events in memory, in order, and continues. The writer worker commits them in batches. The run waits for a commit only at a barrier, a point where something outside the history would depend on the staged events.

1. The [agent kernel](0102-own-run-transitions-in-a-resident-kernel.md) takes ownership through `ThreadStore.own` when an attempt begins. Ownership needs the server's database workers. A second owner of the same thread is refused. Without an owner each append commits before it returns.
2. Staging assigns the next sequence and the current time. That time becomes the stored `recorded_at`.
3. One batch per thread is in flight. Events staged meanwhile form the next batch, which leaves when the reply arrives. No timer delays a batch. Accepted input starts its commit at once. Any other first event starts it on the next scheduler turn, so events staged together leave together. Request preparation sends what is queued if no batch is in flight.
4. A batch is one member of the [grouped append](0082-group-waiting-event-appends.md). It carries its events, retained outputs, cell commands and the cursor that the owner expects.
5. At most 256 events wait in memory, in flight and queued together. When new events would exceed the limit, the run first waits for the staged ones. A larger single group commits alone, and the run waits for it.

### Barriers

| Point | What the commit protects |
| --- | --- |
| A provider request, and again after a retry wait | The provider never sees input or results that the history lacks |
| A text delta and the signal that a text item closed | A client never sees text that follows an uncommitted event |
| A tool with side effects | The recorded start exists before the effect |
| The result of a tool that would undo its work if the result were lost, such as a started command session | The process stays only when the history names it |
| A cell that commits stored values, and the next cell after it | A later cell reads values that exist |
| A park for a question or worker calls, and the release of its provider session | The wait survives a restart |
| The end of a run | See the next section |

The run also waits for each compaction, retry schedule, account change during a response, worker reply, refused call and pause. The acknowledgment of an input waits for its commit, although preparation of the request has already started.

### What proceeds before a commit

- Preparation of the next request: account choice, saved memory, directory instructions and the compaction plan. It only reads, and the request waits at the barrier.
- `exec`, `wait` and the nested `read`, `files` and `search` calls. They change nothing outside the process. A nested call with side effects waits for every earlier event, including the start of its cell. It checks the batch that carried its own start, so it cannot run on a lost start even after ownership ends.
- A cell start, when the owner holds a confirmed copy of the stored values and no write is pending. Otherwise the start waits for the snapshot that its transaction reads.
- A cell end without stored values. Its outcome is fixed when it is staged. A stop that comes later does not change the stored status, because the run already has the result.

### The end of a run

The owner sends its last facts and the end in one batch and marks the end as conditional. The writer stores the end only if the cursor still matches. Otherwise it stores the facts, drops the end, and the loop reads the history and decides again. Input or a cancellation that arrived in between is therefore never closed over. The caller learns of the end only after the commit.

### Changes by another writer

The cursor holds the last sequence, the [history revision](../../../packages/agent-loop/src/history-revisions.ts) and the schema version. The writer compares it inside the write transaction. An append moves the sequence, an edit or deletion moves the revision and a migration moves the schema version.

On a mismatch the writer still stores the facts, after the actual last sequence, and reports the move. The owner corrects its sequences, drops its copy of the stored values and reloads the history on its next read. Before a provider request it rebuilds the request until no move remains. If the run is no longer open, it sends no request. The writer also decides the outcome of each cell completion. A different outcome counts as a move.

A successful receipt confirms a write, not permission for the next effect. The kernel checks the active run after settling the prefix and before dispatching a provider request or invoking an effectful tool. A deferred tool commit checks again. After a retry wait the kernel revalidates the history even if there was no local write. It does not hold the command gate during the wait or provider session release.

The writer checks the active run in the transaction that publishes waits, answers, worker replies or additional input for an existing run. If the guard fails, it stores none of that batch or its retained output. The kernel does not publish the wait or accept input into the closed run. Closing facts for a cancelled call can still follow the cancellation.

### Failure

A failed or lost reply to a batch of the run discards that batch and every queued event. The store does not send a batch again, because a lost reply does not prove that the write failed. All later writes and barriers of the run fail with the same error.

The loop stops the run before it clears the failure. It then reloads the history and records `RunPaused` if the run is still open. A pause, also after a provider error, is conditional like the end, so it never follows a cancellation that the run has not read. Until a reload finds them in the history, writes that refer to a discarded item, call or cell are refused.

### Commands from outside the run

Submit, answer, withdraw and cancel pass through the same gate as the run's writes, in arrival order. A command waits for the staged events, then commits its own events in a separate batch before it returns. If that batch fails, only the command fails. The owner cannot know whether a lost reply was saved, so it treats the failure as a change by another writer and reads the history again before the next provider request. If the run has failed or its ownership has ended, the command commits directly, and the failure of the run remains. Cancel commits `RunCancelled` and stops the live work at once, ahead of the writes that still wait at the gate. It then clears a failure.

A cancellation that another process writes also stops the run when the run finds it. The run stops its tools, closes its cells and reads the history again. A queued input then starts, as after a normal end.

### Readers

- Only the owner sees staged events, through `readForRun`.
- Other reads through the thread store wait for the staged events. Submit therefore sees a question or an input that the run has staged but not committed.
- Workspace reads, other processes and SQL clients see committed rows.
- Observers receive each event after its commit, in sequence order.

When ownership ends, the owner commits what remains and gives its confirmed events to the history cache. A paused run can leave a live cell. A write of that cell that waited for the gate then commits directly, unless it refers to a discarded item, call or cell.

## Invariants

- No provider request, side effect, published text or acknowledged input depends on an uncommitted event.
- Staged events commit in the order in which the run staged them.
- A run end commits only against the history that decided it.
- The store never sends a batch twice.
- A failed run cannot pass another barrier.
- A failed command from outside does not fail the run.

## Alternatives considered

- **One commit per event.** Every event waits for the writer, including those that nothing depends on yet.
- **One commit per turn.** A crash could lose the record of a tool that already changed files.
- **A timer that groups writes.** It delays an idle writer, and a barrier would still have to end the wait. A batch in flight groups writes without a delay.
- **A separate log file.** It would need its own recovery and an order against the history. Triggers, projections and readers depend on `thread_events`.

## Consequences

A crash can lose more than before: closed items, read results and finished cells without stored values since the last barrier. It can also lose the result of a tool with side effects. Its start is stored, so recovery reports that the call was interrupted and may have partly run. The next request can repeat model work.

A write failure reaches the run at its next barrier, not at the event that caused it. The user sees a pause with the reason `ThreadStoreFailed`.

The recorded time is the time of the event, not of its commit. After an append by another writer, times can decrease as sequences increase.

One `ThreadStore.write` span covers one batch. The number of commits depends on timing, not only on the events.

When this decision is accepted, ADR-0012 and ADR-0071 need a link to it from their status.

## References

- [Staged thread](../../../packages/agent-loop/src/staged-thread.ts), [command order](../../../packages/agent-loop/src/staged-commands.ts) and [resident view](../../../packages/agent-loop/src/staged-history.ts)
- [Cursor check and conditional end](../../../packages/agent-loop/src/database-worker-append.ts)
- [Request preparation](../../../packages/agent-loop/src/run-request.ts), [response runner](../../../packages/agent-loop/src/run-response.ts), [tool pipeline](../../../packages/agent-loop/src/tool-pipeline.ts) and [cells](../../../packages/agent-loop/src/code-mode-cells.ts)
- [Run end](../../../packages/agent-loop/src/run-decision-execution.ts), [failure](../../../packages/agent-loop/src/run-failure.ts) and [cancellation](../../../packages/agent-loop/src/run-cancellation.ts)
- Tests of [staging](../../../packages/agent-loop/src/staged-thread.test.ts), [barriers](../../../packages/agent-loop/src/staged-run.test.ts), [requests](../../../packages/agent-loop/src/staged-request.test.ts), [launch](../../../packages/agent-loop/src/staged-launch.test.ts), [cancellation](../../../packages/agent-loop/src/staged-cancellation.test.ts) and [failure and release](../../../packages/agent-loop/src/staged-release.test.ts)
