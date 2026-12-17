# ADR-0076: Resume scheduled retries and decide run completion from history

**Date:** 2026-12-16

**Status:** Accepted

## Context

[ADR-0021](0021-retry-transient-model-request-failures.md) item 9 ties the retry count and wait to one `run` call. After a restart the loop sends the next model request at once and starts a new count. ADR-0021 kept that rule because a restart was a user action and no event told a spent budget from a crash during a wait. [ADR-0075](0075-record-model-attempts-and-response-outcomes.md) now records the start, failure and interruption of every model attempt, so the history can tell them apart.

Live execution and recovery chose the next run transition with different code. The live loop used the decision and retry count it held in memory. Recovery replayed the saved decision, waited for any pending worker call and reset the count. A recovered coordinator therefore waited for a sibling worker even when the live loop would have sent the results of its own tool calls.

The quota resume of [ADR-0067](0067-hold-input-or-switch-models-at-a-usage-limit-pause.md) owns a private timer loop. A Persistent mode would need wakes that survive a restart. A second private timer loop would repeat the waits, the claim and the backoff with different rules.

## Decision

The agent loop derives retry state and the next run transition from committed history, both while it runs and when it recovers. The server honors durable schedules after a restart through one wake primitive. It never restarts interrupted work by itself.

1. **Retry state.** [Retry state](../../../packages/agent-loop/src/response-retry.ts) comes from the run history. The count is the attempt of the latest `ResponseRetryScheduled` since the last `ResponseEnded` or `RunPaused`. The planned time is its `retryAt` until a `ResponseStarted`, `ResponseFailed`, `ResponseInterrupted` or `InputAccepted` follows. Interrupt input still skips the wait. A wait never exceeds the 60-second limit for a requested wait, even after a clock change. This replaces ADR-0021 item 9. A restart keeps the count and the wait, and a continuation after a pause starts a new count.
2. **Completion policy.** [Run completion](../../../packages/agent-loop/src/run-completion.ts) turns the committed history into `Request`, `Wait` or `End`. A pending question waits. A run that parked for its worker calls waits until a reply requires continuation, unless the run is paused. A run counts as parked when its latest response event is a `ResponseEnded` whose decision is not `Continue`, or one that worker calls followed. Otherwise, interrupt input, a `Continue` decision or a ready task sends a request. Any other decision ends the run with its failure. Live execution and recovery both call the policy, so a recovered run makes the same transition as an uninterrupted run.
3. **Scheduled wakes.** [Scheduled wakes](../../../apps/server/src/scheduled-wakes.ts) give each durable schedule one timer per key and an absolute due time. At that time, a callback validates and claims the schedule or returns a later due time. `Busy` and `Unavailable` repeat with backoff, and any other failure abandons the wake. Quota resume arms its saved jobs through this primitive.
4. **Run wakes.** When the server starts, [run wakes](../../../apps/server/src/run-wakes.ts) find each unarchived coordinator thread whose latest retry boundary is `ResponseRetryScheduled` and arm a wake at its `retryAt`. Worker runs are left to delegation recovery, which continues a worker only for an open task of its coordinator. The wake starts a continuation only while the same retry is pending, and checks again under the thread lock. The loop then applies the saved count and time. The continuation counts as started at `ResponseStarted`, so the run accepts steering during the retried request. A quota resume still waits for confirmed work. `ResponseStarted` also ends the pending retry, so a crash during the retried request leaves the run for the user to continue.

## Invariants

- Given the same committed history, a recovered run makes the same transition as an uninterrupted run.
- A restart never renews the retry budget of an open run.
- An automatic wake continues a run at most once for each scheduled retry, and never after a cancel, a run end, a pause, an archive or a started request.
- The server never repeats an interrupted model request or tool call without a schedule or a user action.

## Alternatives considered

- **Keep the retry count in memory.** Live execution and recovery would keep two rules for one budget, and a restart would renew it.
- **Continue every open run at startup.** An interrupted request or tool call can be what stopped the server. Repeating it could loop, and [ADR-0012](0012-run-the-agent-loop-item-by-item.md) retires interrupted tool calls with a result.
- **A table of run wakes.** `ResponseRetryScheduled` already records the run, the attempt and the time, and validity is a question about the history. Quota resumes keep their table because it holds the windows that the user chose to wait for.
- **Separate live and recovery transitions.** The rule for parked runs would need two implementations, and they had already diverged.

## Consequences

A server restart during a retry wait continues the run at its planned time without user input. Until the wake fires, the thread shows an interrupted run. A recovered coordinator sends the results of its own tool calls while sibling workers run. A crash during a model request leaves the saved count, so the user's continuation cannot exceed three retries between ended responses. The startup scan reads the latest retry boundary of each unarchived thread through the primary key of `thread_events`.

A Persistent mode could add a wake by projecting it from history and arming it the same way. Worker reconciliation remains a separate recovery path, as [delegation](../ARCHITECTURE.md#delegation) describes.

## References

- [ADR-0021](0021-retry-transient-model-request-failures.md), [ADR-0057](0057-recover-from-committed-response-decisions.md), [ADR-0067](0067-hold-input-or-switch-models-at-a-usage-limit-pause.md) and [ADR-0075](0075-record-model-attempts-and-response-outcomes.md)
- [Retry state tests](../../../packages/agent-loop/src/response-retry.test.ts), [restart test](../../../packages/agent-loop/src/agent-loop-retry.test.ts) and [completion tests](../../../packages/agent-loop/src/run-completion.test.ts)
- [Run wake test](../../../apps/server/src/run-wakes.test.ts) and [quota resume tests](../../../apps/server/src/quota-resume.test.ts)
