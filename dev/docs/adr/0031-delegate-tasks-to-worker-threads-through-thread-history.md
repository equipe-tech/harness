# ADR-0031: Delegate tasks to worker threads through thread history

**Date:** 2026-12-06

**Status:** Accepted

**Supersedes:** [ADR-0006](0006-commit-orchestration-state-before-side-effects.md), [ADR-0007](0007-coordinate-agents-through-tasks-dispatches-and-mailboxes.md), and [ADR-0010](0010-give-agents-orchestration-as-native-tools.md)

## Context

Harness exists so that agents can work as a team. No agent can hand work to another agent today.

ADR-0006, ADR-0007, and ADR-0010 proposed the design on 2026-12-02, before the agent loop existed. They follow T3 Code and Orca: a decider with read models and an outbox, tables for tasks, dispatches, and mailboxes, and orchestration tools that a script calls. None of them was implemented.

The system that was built since then answers the same needs differently:

- The thread history is the only record of a thread, under [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md). ADR-0006 made read models the source of truth and allowed a bounded event log. Compaction and recall under [ADR-0013](0013-compact-the-history-without-a-model-request.md) read the full history.
- The agent loop commits each closed item before its effect and recovers after a crash without running a tool call again, under [ADR-0012](0012-run-the-agent-loop-item-by-item.md).
- A run can park for an answer that arrives later, release its execution resources, and continue in another process, under [ADR-0023](0023-park-runs-for-user-questions.md).
- Every thread history lives in one SQLite database, and an input ID already makes a repeated input return its first receipt.

Tardigrade reaches durable delegation without an outbox or a task table. It records an accepted effect in the same event log that holds the state. It delegates through an invocation with a stable identity that the receiver deduplicates. The reply stays a durable obligation until the caller records it.

A cell cannot wait for a worker. A cell ends at five minutes, and a restart interrupts it without a replay, under [ADR-0014](0014-work-through-code-mode.md) and [ADR-0020](0020-run-cells-in-quickjs-workers.md).

## Decision

A coordinator delegates a task with the model-facing `delegate` tool. The coordinator's thread history records the task and its result, and the server derives every worker action from thread histories.

1. `delegate` is available to the model beside `ask`, in direct mode and in code mode. A cell cannot call it. It takes the task as text.
2. At the end of a response, the loop records `TaskDelegated` for each valid call, with the run ID, the tool call ID, a new worker thread ID, the task, and the provider account of the run when it has one. The events commit with the response end in one transaction. Sibling tools finish normally. Composition sets how many tasks one response can delegate, and a call past that limit gets a tool error.
3. The run then parks as in [ADR-0023](0023-park-runs-for-user-questions.md). `run` returns without ending the run and releases the cell slots and the provider session. The caller releases the thread lock.
4. The worker thread ID in `TaskDelegated` identifies the task. The server creates the worker thread with that ID and submits the task as input with an input ID derived from the tool call ID. A repeat of either step after a crash creates nothing. The input carries the provider account of the task, and the worker run binds to that account before its first request, under [ADR-0018](0018-bind-each-run-to-its-provider-account.md).
5. A worker thread starts with the working directory, the system prompt, and the thread settings of its coordinator. The thread catalog records the coordinator of each worker.
6. A worker does not receive `delegate`.
7. A task finishes when the worker run that accepted the task input first ends, is cancelled, or pauses. An ended run gives its last assistant text as the result. Every other outcome gives a failure. A later event of the same run does not change the result.
8. The coordinator's loop collects results. Before a run with pending tasks continues, the loop reads the history of each worker. For each finished task it commits `TaskFinished` and the tool result in one transaction. The result reaches the model as the result of the original tool call. The run continues when no task and no question is pending.
9. The server reconciles delegated tasks from thread histories when it starts, when one of its executions ends, and once each second. A reconciliation reads the runs whose latest task event has no later run end. It creates missing workers, continues worker runs that have no live owner, and calls `run` on a coordinator when a result is ready or when every result is committed and the run did not continue. The trigger carries no state, so a result that another process committed has the same effect as a result from the server. A continuation that fails repeats on the next tick.
10. Cancel on a coordinator commits a `Cancelled` result for every pending task and ends the run in one transaction. The server then reads the cancelled tasks from the history and stops each worker. It cancels the run that accepted the task input and no other run of the worker. If no run accepted the input yet, the worker's history records the input as accepted by a cancelled run, so no later run starts the task. One reconciliation starts or stops workers at a time.
11. Input for a coordinator with pending tasks waits until the tasks finish. A pending question still takes the next input as its answer.
12. Only the server offers `delegate` and starts workers. A loop in the CLI still collects finished results before it continues a run, and it does not continue a run that has pending tasks.

## Invariants

- A `TaskDelegated` event has at most one `TaskFinished` event, and its tool call has exactly one result.
- A task has exactly one worker thread and exactly one input in that thread.
- Only the loop that runs a thread appends a task result to that thread's history.
- No task state exists outside thread histories and the thread catalog.

## Alternatives considered

- **A decider, read models, command receipts, and an outbox, as in ADR-0006 and T3 Code.** They add a second source of truth beside the thread history and contradict ADR-0011. The loop already commits intent before each effect, and an input ID already deduplicates a repeated command.
- **Tables for tasks, dispatches, and mailboxes, as in ADR-0007 and Orca.** A dispatch fences a second attempt, and no second attempt exists here: a coordinator that wants a retry delegates again. A mailbox serves messages between peers, which no accepted use needs yet. The Orca schema needs 52 migrations for this model.
- **A nested `tools.delegate` call in a cell, as in ADR-0010 and the Tardigrade `agents.run` package.** A cell cannot outlive five minutes or a restart, and a worker run can take longer than both.
- **Tardigrade as a dependency.** Its atoms would replace the agent loop of ADR-0009 and ADR-0012. Its README states that its APIs can change, and its delegation package exists only in its deprecated generation.
- **The server writes each result into the coordinator's history.** Two owners would then append to one history. Collection by the loop keeps one writer and makes a repeated wake harmless.
- **A new worktree for each worker.** A project is a directory and need not be a Git repository. A worktree also hides the uncommitted changes of the coordinator from the worker.
- **Delegation from a worker.** Depth and spend need limits first, and no limit exists for either.

## Consequences

Delegation adds two events and no table. A crash at any point leaves thread histories from which the server finishes the work.

The coordinator does not work while its tasks are pending, and input for it waits. A user who wants to redirect it cancels the run first.

A coordinator with pending tasks has no live run owner. Its thread status is running while a task is pending.

The server finds open task runs through a rebuildable projection of coordinator IDs, maintained transactionally from thread events. It holds no independent task state. A partial index gives the latest progress of each worker, so a tick reads full histories only after a change. Older read-only databases derive open runs from history without installing the projection. The thread catalog gains a `coordinator` column. `TaskDelegated` and `InputQueued` gain an optional provider account.

Workers share the working directory of their coordinator. Patch locks under [ADR-0029](0029-share-patch-locks-across-processes.md) serialize patches to the same file, but they do not prevent two workers from making changes that conflict in meaning. A worktree for a task needs a later decision.

A worker can call `ask`. The question appears on the worker thread, and the task stays pending until the user answers.

A paused worker run finishes its task with a failure, although the worker thread can still continue that run later. The coordinator does not receive a later result.

No attempt budget exists. The server continues an ownerless worker run when it first reads the task and when the progress of the coordinator's tasks changes, and the loop never repeats a tool call. A task whose worker cannot start stays pending until then or until the user cancels the coordinator run.

A worker whose account differs from the signed-in account does not send the task. Its run ends with the account failure of ADR-0018, and the task finishes with that failure.

A stop that another process blocks stays in server memory and repeats on each reconciliation. A server restart drops it, and the worker run then has no owner. A spend limit per worker and delegation from a worker need later decisions.

Workers cannot send messages to each other or to their coordinator before they finish. Tasks have no declared dependencies: a coordinator orders dependent work across responses.

[ADR-0003](0003-run-agents-through-one-local-server.md) stays proposed. The CLI still runs threads in its own process, without delegation.

## References

- [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md), [ADR-0012](0012-run-the-agent-loop-item-by-item.md), and [ADR-0023](0023-park-runs-for-user-questions.md).
- Tardigrade system contracts, including effect acceptance in the journal: [`packages/core/quint/README.md` at `12818f8`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/packages/core/quint/README.md).
- Tardigrade invocation identity and durable replies: [`packages/platform/quint/invocationReplay.qnt`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/packages/platform/quint/invocationReplay.qnt) and [`packages/core/quint/invocation/messageReply.qnt`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/packages/core/quint/invocation/messageReply.qnt) at `12818f8`.
- Tardigrade threads and child placement: [`docs/concepts/threads.md` at `12818f8`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/docs/concepts/threads.md).
- Tardigrade child agents, depth, and budgets: [`packages/deprecated/agent/src/packages/agents.ts` at `12818f8`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/packages/deprecated/agent/src/packages/agents.ts).
- T3 Code durable intent: [`docs/internals/01_architecture.md` at `0353e27`](https://github.com/pingdotgg/t3code/blob/0353e276be35d8ab1a84d0d009db8c5bb7388cdd/docs/internals/01_architecture.md#durable-intent-and-side-effects).
- Orca orchestration schema: [`src/main/runtime/orchestration/db/schema` at `594fe53`](https://github.com/stablyai/orca/tree/594fe53b6e3afc3cdab79367dbd6e4c0ef7834b1/src/main/runtime/orchestration/db/schema).

2026-12-07: [ADR-0033](0033-route-worker-questions-and-messages-through-the-coordinator.md) supersedes items 7 and 11 and the consequences on worker questions and worker messages. A worker question returns to the coordinator, and the coordinator sends text to a worker with `message_worker`. ADR-0033 also amends items 2, 4, 6, 8, and 10 and the second invariant: a worker thread can receive several tasks in sequence, and a coordinator run that stops closes its open tasks.

2026-12-07: [ADR-0034](0034-choose-worker-thread-settings-per-task.md) amends items 4 and 5. The coordinator chooses the model, thinking level, and speed of a worker in the `delegate` call, and an omitted value takes the value of the coordinator. `TaskDelegated` still records the provider account of the run as item 2 states. The worker input carries that account only when the saved worker model has the provider of the saved coordinator model.

2026-12-22: [ADR-0101](0101-give-workers-a-role.md) amends items 1, 2, and 5. `delegate` takes a role name, `TaskDelegated` records the role, and the worker thread adds the instructions of the role to the system prompt of its coordinator. A read-only worker does not receive the tools that change files or run commands.

2026-12-22: [ADR-0102](0102-stop-workers-and-resume-on-each-reply.md) amends items 1, 6, and 10. A coordinator also receives `stop_worker`, which closes one task and keeps the run and its other tasks. A worker does not receive it. Each result and `Interrupt` input resume a coordinator with pending tasks, so a user no longer has to cancel the run to redirect it.

2026-12-22: [ADR-0103](0103-isolate-a-worker-in-its-own-worktree.md) adopts a worktree for a worker that its coordinator delegates with `isolate`. It supersedes the rejected alternative on worktrees for that case. Without `isolate`, a worker still shares the working directory of its coordinator.

2026-12-24: [ADR-0109](0109-tell-agents-how-to-wait-and-report.md) amends item 5. The server appends a worker brief to the system prompt that a worker takes from its coordinator.

2026-12-25: Amends item 10. Its last sentence described one lock for every coordinator, which kept a delivery from starting work that a cancel had just closed. That lock has been one lock per coordinator since 2026-12-11, but one loop still served the coordinators in turn, so a coordinator waited for the worktrees and checkout hooks of another. Now one reconciliation starts or stops the workers of one coordinator at a time, and different coordinators reconcile at the same time. A cancel still waits for the reconciliation of its own coordinator. All reconciliations together read at most eight histories, start at most eight workers, and add at most eight task worktrees at once. Eight is as many worker calls as one coordinator can have pending, so one coordinator is never slower than before.
