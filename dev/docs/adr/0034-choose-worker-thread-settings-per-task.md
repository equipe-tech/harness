# ADR-0034: Choose worker thread settings per task

**Date:** 2026-12-07

**Status:** Accepted

**Amends:** items 4 and 5 of [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md), and item 7 of [ADR-0033](0033-route-worker-questions-and-messages-through-the-coordinator.md) on the thread settings and the provider account of a worker.

## Context

Under ADR-0031 and ADR-0033, a worker runs on the model, thinking level, and speed of its coordinator. The server copies the current settings of the coordinator to a worker before each new task. A coordinator cannot send a small task to a cheaper model, a hard task to a higher thinking level, or an urgent task to a faster speed.

The thread settings already exist per thread. The model router serves Claude and Codex models in one process, and `UpdateThreadSettings` validates a selection against the provider catalog under [ADR-0027](0027-share-thread-settings-updates.md).

Each worker call carries the provider account of the coordinator run under ADR-0031 item 2. Only a Codex model binds a run to an account. A worker on another provider would record a ChatGPT account that never serves it.

## Decision

The coordinator chooses the thread settings of a worker in the `delegate` call. The settings stay with the worker for every later task.

1. `delegate` takes optional `model`, `thinking`, and `speed` arguments beside `task`. `thinking` and `speed` take only the domain values. The tool description lists each model that is not retired, with its provider, thinking levels, and speeds.
2. Each omitted argument takes the value of the coordinator run. The loop validates the result against the model catalog. A named model must not be retired, and the inherited model of the coordinator can be retired. An unknown model, or a thinking level or speed that the model does not accept, gets a tool error that names the valid values. The loop never replaces a value silently.
3. `TaskDelegated` records the validated thread settings in `settings`. A `message_worker` call that delegates a new task to a finished worker records the settings of the first `TaskDelegated` event of that worker.
4. The server creates a worker thread with the settings of its `TaskDelegated` event. An event without settings, from an older history, gives the worker the settings of its coordinator. The server never changes the settings of an existing worker thread.
5. A worker call still records the provider account of the coordinator run. The server passes that account to the worker input only when the saved model of the worker has the provider of the saved model of the coordinator. The saved models are the ones that the worker run and the coordinator run use, also for a worker from a history without settings. A worker on another provider binds its run as a new run does.

## Invariants

- A worker thread keeps the thread settings that its first task set.
- A `TaskDelegated` event with settings names a model that the catalog offered when the loop recorded the event, with a thinking level and a speed that the model accepts.
- A worker run never binds to the provider account of a coordinator on another provider.

## Alternatives considered

- **Separate `fast` and `ultrafast` flags.** The speeds exclude each other, and the thread settings already hold one speed.
- **Fall back to a valid thinking level or speed of the chosen model.** A silent change hides the cost and latency of the task from the coordinator. A tool error lets the model choose.
- **Copy the current settings of the coordinator before each task, as ADR-0033 did.** A worker would lose the settings that its coordinator chose for it.
- **Let `message_worker` change the settings of a worker.** A worker keeps one model for its history, and the coordinator can delegate a new task to a new worker.

## Consequences

The coordinator tool definitions grow with the model catalog, and the context estimate of a coordinator counts the list.

A change of the coordinator settings no longer reaches its existing workers. A user who wants another model for a worker asks the coordinator to delegate to a new worker.

A worker on another provider starts without the account of its coordinator. A Codex worker of a Claude coordinator binds to the signed-in ChatGPT account.

No limit restricts the models that a coordinator chooses. A spend limit per worker still needs a later decision.

## References

- [`packages/agent-loop/src/task-delegation.ts`](../../../packages/agent-loop/src/task-delegation.ts) defines `delegate` and the settings of a delegated task.
- [`packages/agent-loop/src/run-response.ts`](../../../packages/agent-loop/src/run-response.ts) validates the settings.
- [`apps/server/src/thread-execution.ts`](../../../apps/server/src/thread-execution.ts) passes the provider account to a worker input.
- [`packages/thread-runtime/src/thread-runtime.ts`](../../../packages/thread-runtime/src/thread-runtime.ts) creates the worker thread with its settings.

2026-12-22: [ADR-0101](0101-give-workers-a-role.md) adds agent definitions to the order of settings. An omitted value takes the value of the definition of the worker role, and then the value of the coordinator.
