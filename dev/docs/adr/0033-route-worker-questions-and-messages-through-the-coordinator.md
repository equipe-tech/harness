# ADR-0033: Route worker questions and messages through the coordinator

**Date:** 2026-12-07

**Status:** Accepted. Item 4 and the wait rules in items 7, 11, and 15 are superseded by [ADR-0056](0056-resume-the-coordinator-on-worker-questions.md). [ADR-0088](0088-preserve-worker-answers-during-command-session-recovery.md) supersedes the pause rule in item 2 for command session recovery after a committed end. [ADR-0102](0102-stop-workers-and-resume-on-each-reply.md) supersedes item 11.

**Supersedes:** items 7 and 11 of [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md), and its consequences on worker questions and worker messages. Amends items 2, 4, 6, 8, and 10 and the second invariant of the same ADR.

## Context

Under [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md), a worker that calls `ask` parks as in [ADR-0023](0023-park-runs-for-user-questions.md). The question stays on the worker thread, and only input on that thread answers it. The coordinator stays parked until every task finishes. A worker cannot reach its coordinator before it finishes, and a coordinator cannot reach a worker after it delegates.

The web app will hide worker threads, and the worker panel has no composer. A user then has no place to answer a worker question.

The coordinator often holds the answer. It wrote the task, and it holds the instructions of the user. When it does not hold the answer, it can ask the user with its own `ask`.

Orca routes a worker question to the coordinator. The worker runs `ask`, and the coordinator runs `reply --id` when the answer follows from the task or the instructions of the user. Otherwise the coordinator asks the user first. The coordinator also sends text to a worker in any state with `send --to dispatch:<id>`. A finished worker takes that text as a follow-up task. Tardigrade lets an escalatable child call a method of its parent while the `run` of the parent stays pending.

A model request needs one result for each tool call of the previous response. A coordinator run therefore cannot continue while one of its calls still waits for a worker.

## Decision

A worker question returns to the coordinator as the result of its pending worker call. The coordinator sends text to a worker with the model-facing `message_worker` tool. Thread histories still hold all task state, and the server still derives every worker action from them.

1. A worker call is a `delegate` call or a `message_worker` call. Each worker call submits one input to one worker thread and parks the coordinator run, as `delegate` does in ADR-0031. The input ID derives from the tool call ID.
2. A worker replies to a worker call when the run that took the input stops or asks a question. A run takes an input through `InputAccepted` or `QuestionAnswered`. The reply is the first later `RunEnded`, `RunCancelled`, or `RunPaused` event of that run, or the first later `QuestionAsked` event of that run whose tool call has no result. Only a later worker call of the same task answers that question, so the reply of a pending worker call does not change.
3. The coordinator's loop collects replies before it continues a run. For a question, it commits `TaskAsked` and the tool result in one transaction, and the task stays open. For a stop, it commits `TaskFinished` and the tool result in one transaction. Each result names the worker thread ID. A question result also holds the question and its options.
4. The run continues when no worker call and no question is pending. A question from one worker therefore reaches the model after the other worker calls of the same response return.
5. `message_worker` takes a worker thread ID and a text. It is available to a coordinator beside `delegate`, and a cell cannot call it. A worker receives neither tool.
6. At the end of a response, the loop records each valid `message_worker` call with the provider account of the run.
   - If the worker has an open task in this run, the loop records `WorkerMessaged` with the tool call ID, the worker thread ID, and the text.
   - Otherwise, the loop records `TaskDelegated` with the existing worker thread ID and the text as the task. The message delegates a new task to the same worker thread.
   - A call for a thread that this coordinator never delegated to gets a tool error. A second call for the same worker in one response also gets a tool error. The limit of ADR-0031 item 2 counts worker calls.
7. The server submits the text to the worker thread through the existing input path.
   - A worker with a pending question takes the text as the answer, as in ADR-0023.
   - A worker without an open run starts a new run with the text and keeps its history.
   - A worker takes work only from the open task of its coordinator. Before the server submits the text, it cancels an open worker run that took no input of that task, and it withdraws each queued input that belongs to no call of that task. A new task therefore never continues the run of a closed task, and its run binds to the provider account of its own call.
   - A withdrawal commits `InputWithdrawn` with the input ID. No run accepts a withdrawn input, so its text reaches no model request, no compaction, and no timeline. A repeat of the submit queues nothing. A withdrawal leaves an open run of the worker untouched.
   - Before the server submits a new task to an existing worker, it copies the model, thinking level, and speed of the coordinator to the worker thread. A worker therefore runs each task on the provider that the user chose for the coordinator.
   - A delivery is complete when the worker run has an owner, waits for an answer, or replied. Until then, the server repeats the delivery on each tick. It also repeats a delivery when the owner that it saw exits.
   - The loop commits the acceptance of an input and the account binding of its run in one transaction. A run that accepted an input without a binding takes the account of that input when it continues.
   - The coordinator run continues only after every worker call returned. A worker therefore runs at that moment only while its stop is still pending. The delivery then fails with `Busy`, and a delivery that fails repeats on the next tick.
8. `TaskAsked` and `TaskFinished` name the task by the tool call ID of its `TaskDelegated` event. The tool result in the same transaction belongs to the pending worker call of that task. A task is open from `TaskDelegated` to `TaskFinished`, and a worker thread has at most one open task.
9. The coordinator escalates with its own `ask` when the answer does not follow from the task or the instructions of the user. The tool descriptions state this rule. The user answers on the coordinator thread.
10. A coordinator run that stops closes its open tasks. Cancel commits `TaskFinished` for every open task, a `Cancelled` result for every pending worker call, and `RunCancelled` in one transaction. A run end commits `TaskFinished` for every open task and `RunEnded` in one transaction. The server then stops the worker of each task that closed without a worker reply. It applies the rule of item 7 to that worker, so it cancels the run and withdraws the queued inputs that no open task holds. The server commits the cancel of a run under the permit that serializes deliveries. No delivery therefore starts for a call that the cancel already closed.
11. Input for a coordinator with a pending worker call waits until the worker replies. A pending question of the coordinator still takes the next input as its answer.
12. The server reconciles worker calls as ADR-0031 item 9 reconciles tasks. The partial index also covers `WorkerMessaged`, `TaskAsked`, and `QuestionAsked`. A tick therefore finds a worker question without a read of full histories.
13. Only a worker call starts or continues a worker run. The server rejects client input for a worker thread with `WorkerThread`. It rejects a client change of the model settings of a worker thread with the same reason, because the coordinator sets them. A client that follows a worker thread does not continue its run. A client can still cancel a worker run.
14. When the server starts, it applies the rule of item 7 to each worker thread that has an open run or whose last event is a queued input. It keeps a paused run, because that run shows the failure of its worker. It reads the worker history before the coordinator history, so a task that opens between the two reads keeps its run.
15. A coordinator whose last worker reply is committed continues when no model response followed that reply. Queued input, accepted input, an account binding, and a compaction can follow the reply, because the loop commits them while it prepares the request. The answer of the user to a question of the same response can also follow it.

## Invariants

- A `TaskDelegated` event has at most one `TaskFinished` event. After its coordinator run ends or is cancelled, it has exactly one.
- A worker call has exactly one tool result and exactly one input in one worker thread.
- A worker thread has at most one open task.
- Only the loop that runs a thread appends a worker reply to that thread's history.
- No task state exists outside thread histories and the thread catalog.
- Only a worker call starts or continues a worker run.

## Alternatives considered

- **A composer in the worker panel.** The user would answer each worker on its own thread. The user must then follow every worker and repeat context that the coordinator already holds.
- **A card above the coordinator composer.** The server would show a worker question in the coordinator view and submit the answer to the worker thread. The coordinator would never read the question or the answer, so its later work could contradict them. Each question would also need the user, even when the task already states the answer.
- **Background children, as in Tardigrade `agents.run` with `background: true`.** The coordinator would continue while its workers run and collect each result through a handle. That needs a second result path beside the tool result, and limits on depth and spend that do not exist.
- **Every question counts as a reply, including an answered one.** A history saved before this decision can hold a question that a user answered on the worker thread. The coordinator would receive that question again and ask the user a second time. A question of a cancelled run would also reach the coordinator in place of the cancellation.
- **A withdrawn worker input recorded as accepted by a cancelled run, as in ADR-0031 item 10.** The next request of the worker would carry the text of a task that its coordinator closed. A withdrawal behind a live run would also cancel that run.
- **A tool error for a message to a worker of another provider.** The coordinator would start a new worker, and the conversation of the first worker would be lost for the task. A coordinator thread already replays its history to the provider that the user selects, and a worker thread follows the same rule.
- **A composer for workers beside the coordinator route.** A user could then answer a worker while its coordinator also answers it. The server could not tell a worker run that a user continued from a run that lost its task, so it could not stop the second kind after a restart.
- **A message that interrupts a running worker, as Orca `send --interrupt`.** The coordinator run waits for every worker call, so it sends no message while a worker works on a task. The state exists only when a client also writes to the worker.
- **`WorkerMessaged` for a message to a finished worker.** A worker that asks after such a message would wait for an answer without an open task. A cancel could not find it. With `TaskDelegated`, every worker that waits for its coordinator has an open task.
- **An unanswered task stays open after the coordinator run ends.** Task state would span runs, and a worker would wait for an answer that no run owes. A later message still reaches that worker thread as a new task.

## Consequences

The decision adds three events, `WorkerMessaged`, `TaskAsked`, and `InputWithdrawn`, and no table. The reconciliation reads the new index `thread_events_worker_progress`. The thread store creates it when it opens, and the reconciliation opens the store when it finds only the prior index `thread_events_task_progress`.

The thread store keeps the prior index, because the previous build finds open tasks only through it. The previous build can therefore run on the same database until a thread holds `WorkerMessaged`, `TaskAsked`, or `InputWithdrawn`. It cannot read a thread that holds one of these events, so a rollback after that point needs a database copy from before the upgrade. A later release can drop the prior index.

Every result of a worker call starts with the worker thread ID, including the result of a `delegate` call that finished. The coordinator learns a worker thread ID only from these results.

The coordinator still does not work while a worker call is pending. Input for it waits, and a user who wants to redirect it cancels the run first.

A worker that waits for an answer holds no execution resources, so a coordinator can hold any number of open tasks. The response limit bounds the workers that one response starts or continues.

Orca delivers a message to a working worker when its turn ends, or interrupts it on request. Here a coordinator cannot reach a worker that runs. It cancels its own run to stop its workers.

`TaskAsked` carries the question and its options, because the timeline omits tool results. The timeline of the coordinator shows the question as a step of its own. It shows a `message_worker` call as a worker message with its text, apart from a delegated task. The web app marks a pending question in a worker thread as waiting for the coordinator.

The stop of a worker stays in server memory while the server runs, as in ADR-0031. After a restart, item 14 derives the stops from thread histories. A stop between two withdrawals leaves a queued input behind an `InputWithdrawn` event. Item 14 does not find that input, and item 7 withdraws it before the next delivery to that worker.

A client that cancels its own queued input keeps the rule of ADR-0031 item 10. The input is recorded as accepted by a cancelled run, and it stays in the conversation of the user.

A history saved before this decision can hold a worker run that a user continued on the worker thread. If that run took the input of an open task, it keeps running, and its stop is the reply. Otherwise the server cancels it at the next start. The server also withdraws a client input that is still queued on a worker thread.

The CLI can still follow a worker thread and cancel its run. A prompt for a worker thread fails with `WorkerThread`.

Worker-to-worker messages, delegation from a worker, and a coordinator that works while its workers run need later decisions.

## References

- [ADR-0023](0023-park-runs-for-user-questions.md) and [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md).
- Worker replies, task closure, and the tools: [`packages/agent-loop/src/task-delegation.ts`](../../../packages/agent-loop/src/task-delegation.ts).
- Open tasks and pending worker calls: [`packages/agent-loop/src/thread-status.ts`](../../../packages/agent-loop/src/thread-status.ts).
- Delivery and reconciliation: [`apps/server/src/delegated-tasks.ts`](../../../apps/server/src/delegated-tasks.ts).
- Open worker runs: `readOpenWorkers` in [`packages/thread-runtime/src/thread-runtime.ts`](../../../packages/thread-runtime/src/thread-runtime.ts).
- Orca `ask`, `reply --id`, and `send --to dispatch:<id>`: [`skill-guides/orchestration.md` at `594fe53`](https://github.com/stablyai/orca/blob/594fe53b6e3afc3cdab79367dbd6e4c0ef7834b1/skill-guides/orchestration.md).
- Tardigrade child agents and escalation: [`packages/deprecated/agent/src/packages/agents.ts`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/packages/deprecated/agent/src/packages/agents.ts) and [`packages/deprecated/agent/src/component/escalate`](https://github.com/clavia-labs/tardigrade/tree/12818f854456f8d00d406990b37f30985796261e/packages/deprecated/agent/src/component/escalate) at `12818f8`.

## Notes

- 2026-12-07: [ADR-0034](0034-choose-worker-thread-settings-per-task.md) amends item 7. The server no longer copies the settings of the coordinator to an existing worker, and a worker keeps the settings of its first task. The worker input carries the provider account of a worker call only when the saved worker model has the provider of the saved coordinator model.
- 2026-12-08: A validated user mention is a second source of a worker thread ID. The user can mention a worker of the addressed coordinator, and the server accepts it only when the history of that coordinator delegated a task to the worker, finished workers included. The request projection adds a note with the worker thread ID after the user text. The note dispatches nothing and promises no delivery, so item 13 stands: only a worker call starts or continues a worker. See [ADR-0040](0040-carry-mentions-as-ranges-over-the-input-text.md).

- 2026-12-22: [ADR-0102](0102-stop-workers-and-resume-on-each-reply.md) supersedes item 11 and amends items 1, 5, and 10. `stop_worker` also closes a task, and the server stops its worker as item 10 describes. An `Interrupt` input resumes a coordinator with pending calls. The consequence that a coordinator cancels its own run to stop its workers no longer applies.
