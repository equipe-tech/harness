# ADR-0102: Stop workers and resume on each reply

**Date:** 2026-12-22

**Status:** Accepted

**Supersedes:** item 11 of [ADR-0033](0033-route-worker-questions-and-messages-through-the-coordinator.md) and the batch wait for ordinary completions in [ADR-0056](0056-resume-the-coordinator-on-worker-questions.md). Amends items 1, 5, and 10 of ADR-0033, items 1, 6, and 10 of [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md), and item 5 of ADR-0056.

## Context

A coordinator could not stop one worker. A wrong or unneeded task ran until its worker stopped by itself, unless the user cancelled the whole coordinator run and lost its other workers with it. A message to a working worker gets a tool error, so the coordinator could not redirect it either.

A coordinator also waited for every worker call before it read an ordinary completion. One slow worker delayed the results of all the others, and input for the coordinator waited with them.

A parked coordinator has no live run. Its history holds the open tasks, and the server already continues it when a worker replies, under [ADR-0056](0056-resume-the-coordinator-on-worker-questions.md). The loop parked it again when the reply was a completion and another call was pending.

## Decision

A coordinator stops one worker with the model-facing `stop_worker` tool, and each worker reply resumes it. An `Interrupt` input also resumes a parked coordinator that has pending calls.

1. `stop_worker` takes a worker thread ID. A coordinator receives it beside `delegate` and `message_worker`. A cell cannot call it, and a worker never receives it. It is not a worker call, and it does not park the run.
2. The loop runs the call when the response closes it, under the gate that serializes history writes with Cancel and input. For a worker that has not finished, it commits `TaskFinished`, a `Cancelled` result for a pending worker call, and the result of `stop_worker` in one transaction, in this order. A stop that loses the race with Cancel records only a `Cancelled` result. The worker writes to the same database without that gate, so the transaction writes nothing if the worker's run stopped or paused after the loop read its history. The loop then reads again and decides again.
3. The result says that the stop is requested, that the worker may finish an operation that is already running in the shared working directory, and that `message_worker` gives it a new task with its history kept. It holds the last assistant text of the task, labelled as unfinished and bounded as other tool output.
4. A worker that already finished keeps its result. `stop_worker` says that nothing was stopped and closes no task. The loop commits the real reply only after the response ends, as for every reply, so the model sees it in a later request. Until then the call stays pending: a message to that worker in the same response is refused, and the call still counts toward the worker call limit.
5. An unknown worker and a worker without an open task get a tool error. A stop for a worker that the same response already sends work to also gets one. The opposite order works: after `stop_worker`, `message_worker` in the same response delegates a new task to that worker, and the stop frees its place in the worker call limit.
6. The server needs no new path. It stops the worker of a task that closed without a worker reply, as for Cancel. It cancels only a run that holds no input of an open task, so the stop cannot cancel a newer task.
7. A coordinator run continues when a task finishes or asks a question, when the user answers its question, or when an `Interrupt` input waits. Pending calls show as still working in the model request, as ADR-0056 item 2 describes. A `FollowUp` input, such as a background completion report, waits for the run to end. A pending question of the coordinator still takes the next input as its answer, and a paused coordinator still needs an explicit retry.
8. The server retries a stop that fails. A busy thread or database reader repeats without a bound, as before. Any other failure repeats on the next ticks, up to ten attempts for each closed task. The server keeps one record for each worker with its last closed task, the failures, and whether it finished. Seeing that task again, for example when a sibling finishes, reads nothing and neither restarts nor refills the attempts. A task of that worker that closes later, even while an earlier stop retries, takes over the record with its own ten. A recovery at server start takes the closed task of its coordinator before it reads the worker. The record is in memory, so a server start begins a new one.
9. The server delivers and retries pending calls while the coordinator runs, and continues the coordinator only after it parks. While it runs, progress of a worker, a due retry, or a new run attempt of the coordinator causes a new read, and the other events of the coordinator do not. Before the server submits input to a worker or resumes it, it reads the coordinator history again. Both reads skip a call that is no longer pending and every call of a paused coordinator.

## Invariants

- A `TaskDelegated` event has at most one `TaskFinished` event, and each worker call has exactly one result.
- A stop closes one task and leaves the other tasks of the run open.
- A stop never cancels the call of a worker that had already finished when the stop committed.
- A reply that a model response followed does not resume the run again, also after a restart.
- A worker reply is committed only while no response of the run is open.
- A worker never receives `stop_worker`.

## Alternatives considered

- **A `stop_worker` that parks the run.** There is nothing to wait for, and a later `message_worker` in the same response could not redirect the worker.
- **Run the stop at the end of the response.** An interrupted response would drop it without a result that the model can act on.
- **A new `WorkerStopped` event.** `TaskFinished` and a `Cancelled` result already state it, and an older build could not read a new event.
- **A `Failed` result for the stopped call.** The server would read it as a reply of the worker and leave the worker running.
- **Cancel the worker on the server first, then record the stop.** The side effect would come before the intent in the history.
- **Let a `FollowUp` input resume a parked run.** It would change what background reports mean.

## Consequences

The coordinator works with each result as it arrives and can drop or redirect one worker without losing the others.

A batch of workers can cost one model request for each completion instead of one for the whole batch. Each temporary result that a real or `Cancelled` result replaces changes the request prefix, so a provider session cannot be reused. The added tool changes the tool list of existing coordinator threads once.

Stop is a request. The server cancels the worker run after the stop is committed, so a worker can still change files while the coordinator continues. After ten failed attempts the worker run keeps going until the next delivery to that worker or the next server start.

The server reads the coordinator history and then submits, without the gate of the loop. A stop that commits between these two steps does not prevent the start. The server cancels that run when it handles the closed task, after the delivery, so the worker can run tools until then. A pause of the coordinator that commits there does not prevent the start either, and that worker runs on.

Cancel of a running coordinator can now wait for a delivery in flight, as Cancel of a parked one already did.

A stop closes its task while the response is open. A compaction after that response can drop the stopped call, with its task text. The result of `stop_worker` stays.

The web composer still offers only Stop while workers run, until steering of active runs lands. The CLI and the RPC surface can send input to a parked coordinator. Input during a live response of the coordinator still fails with `Busy`.

No event type and no table is added. An older build can read the histories.

## References

- [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md), [ADR-0033](0033-route-worker-questions-and-messages-through-the-coordinator.md), and [ADR-0056](0056-resume-the-coordinator-on-worker-questions.md).
- [`packages/agent-loop/src/worker-stop.ts`](../../../packages/agent-loop/src/worker-stop.ts) commits a stop.
- [`packages/agent-loop/src/task-delegation.ts`](../../../packages/agent-loop/src/task-delegation.ts) decides when a run continues.
- [`apps/server/src/worker-stops.ts`](../../../apps/server/src/worker-stops.ts) cancels stale worker runs and retries.

## Notes

- 2026-12-28: [ADR-0130](0130-send-one-way-notices-between-threads.md) adds a second reason to continue a parked run: an unread notice from another thread. The workers go on, as after a worker reply.
