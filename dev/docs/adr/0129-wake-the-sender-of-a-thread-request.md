# ADR-0129: Wake the sender of a thread request instead of parking it

**Date:** 2026-12-27

**Status:** Accepted

**Amends:** the `wait_thread` contract, "Deliver once" and the origin rule in [ADR-0107](0107-coordinate-independent-threads-through-requests.md), the runs that receive the coordination tools in [ADR-0113](0113-limit-thread-coordination-by-rules-instead-of-grants.md), the follow-up of several waits in [ADR-0117](0117-keep-background-waits-in-the-database.md), and the parked sender, the shared follow-up and the wait cycles in [ADR-0118](0118-close-a-request-when-its-work-ends.md)

## Context

A coordinator sent a request, called `wait_thread` and stayed parked for five hours. The call releases the provider but keeps the run open. Input from another thread starts a run only in a thread without an open run, so no other thread could reach that coordinator while it waited.

The alternative was to end the turn with `notify`, which was off by default. The run that the outcome then started had no coordination tools, because only a run that the user started directly received them. A coordinator that ended its turn could not send the next request, message another thread or cancel its work. Parking was the only way to keep these tools.

Harness already wakes a coordinator for a background command and for a watch. A thread request can use the same model: end the turn, and continue in a new run.

## Decision

A thread request never holds a run open. The sender ends its turn, and the outcome wakes it in a new run that keeps the authority of the run that asked.

### The wake

1. `wait_thread` is removed. A new call fails with a text that tells the agent to end its turn. A call that an older build parked finishes with the outcome, and a question in the recipient does not release it. If the user writes to the sender, the parked call ends as cancelled. The outcome then wakes the sender like the outcome of a request with `notify`.
2. `notify` defaults to true. The wake is part of `ThreadRequested`, which the server commits before any work starts. No outcome can fall between a check and a registration. In the same transaction, a trigger adds a row to the `request_waits` table. The row stays until the sender accepts the outcome, Harness skips it, or the sender is archived or deleted. The row decides: an outcome without a row wakes nobody.
3. The sender wakes for every outcome of a request with `notify`. If the recipient is no longer accessible, the outcome carries the status without an answer. The server checks the access again when the sender accepts the input. Harness records `ThreadNotificationSkipped` and wakes nobody only if collaboration is off, if the notification can never be delivered, if a parked call already returned the outcome, or if the sender was archived after it sent the request. Restoring the sender does not bring that wake back. A request that it sends after the restore wakes it as usual. A missing model or checkout directory keeps the outcome pending, and Harness tries again.
4. The deciding run of a thread can hold its outcomes back. They then stay pending until a later run ends successfully, also when that is a request run. The same run decides whether a [background wait](0117-keep-background-waits-in-the-database.md) continues the thread, but a wait that ends while the deciding run failed or was cancelled is dropped and not held back.
   - A request run is a run that the request of another thread started, or a run that continues it. A follow-up or a Continue without `mayCoordinate` counts as one that continues a request run.
   - The deciding run is the latest run that Harness does not skip. Harness skips a request run that ended with a failure or that another thread cancelled. Such a run therefore never releases outcomes that an earlier run holds back. If no run is left, nothing holds the outcomes back.
   - The deciding run holds the outcomes back if it ended with a failure, was cancelled or is paused. Most provider failures and usage limits pause a run instead of ending it. A pause lasts until the user continues or cancels the run. If the user cancels a paused run, that is a stop by the user, and the outcomes stay held back.
   - When another thread cancels a request run through `cancel_thread_request`, the optional field `RunCancelled.source` names that thread. Only the server writes it. Without the field, as in old events, the cancel counts as a stop by the user, and Harness does not skip the run.
   - A skipped run that changed the provider account still holds back the outcomes that were already queued, until any input is queued after the change. This is item 5 of the decision in [ADR-0018](0018-bind-each-run-to-its-provider-account.md): input from before the change never starts work on another account. The same applies to a request that was queued in its recipient.
   - A message of the user that a run left queued when it ended with an account change or a billing restriction also holds the outcomes back. No run starts by itself then, and the message goes first. A message that is about to start a run changes nothing in the status.
5. A question in the recipient belongs to the user and does not wake the sender. `tools.thread_status` shows it.

### The authority

6. A run may coordinate if the user started it with a message, or if all the work that woke it belongs to runs that could. The work is a background command, a watch or a thread request. A run that continues another run has the authority of that run. A run that the request of another thread started never may, and an unknown origin means no.
7. The server saves the authority of a wake or a Continue in the optional field `InputQueued.mayCoordinate`. Only the server writes it. Without the field, an outcome, a background follow-up or a Continue that starts a run has no authority. A Continue that an open run accepts changes nothing.
8. One background follow-up holds only work of one authority. Work of a run that may coordinate and work of a run that may not therefore wake the thread in separate runs.
9. Runs that the user did not start with a message can send at most 32 requests after the user last wrote a message or answered a question in the thread. This includes a run that Continue starts. The limits of eight open requests per sender and 32 per project stay.

### The batch

10. Outcomes that are ready together and have the same authority go into one run. Each keeps its own input ID, so a retry repeats none of them. Harness does not wait for requests that are still open.

### The status

11. While the thread awaits an outcome that nothing holds back, it is `Running` without an open run, and `waitingFor` names the recipients. The sidebar and the thread show the saved title or, without one, the title of the request, the first line of the recipient's first input as in the sidebar list, or the thread ID. `tools.threads` and `tools.thread_status` show the saved title or, without one, the thread ID, and `Another thread` for a recipient that the directory hides. They never show the unsaved title that is derived from the first input. A saved title can still summarize that input, because Harness generates automatic titles from it. The user and other threads can write to it in the meantime. This also applies after a request run that Harness skips under item 4. A paused run shows the thread as `Failed`. In every other case the thread keeps the status of its latest run.
12. A thread that will still wake cannot be completed. The user can complete a thread whose outcomes are held back under item 4, once its requests are closed. Rules and other agents still cannot complete it after a failed run or with an unread result. Outcomes that are held back do not block archive either. A paused run is still open, so it refuses both as before.

## Invariants

- A request causes at most one wake, and the wake is saved before the recipient gets the input.
- A sender that waits for a request has no open run because of it.
- No run gains authority from a wake. Work without authority never wakes a run that has it.
- A request that a thread receives never starts another request.

## Alternatives considered

- **Wait in short, bounded calls.** T3 Code does this for a thread that the caller did not start. Harness already knows how to wake a thread, and each expired wait costs a model turn.
- **Hold a lease on the machine in the server.** The parked run would stay open, and other threads still could not reach it.
- **Let every run that a request started send requests.** The original request would close with the interim answer of that run, because the run ends while its own request is open. The sender would act on an answer that is not final.
- **Keep `wait_thread` and deliver other input into the parked run.** Two ways to wait would stay, and the run would mix the work of several senders.
- **Wait for all open requests before the wake.** One slow recipient would hold back the outcomes that are ready.

## Consequences

A coordinator can work through several rounds with other threads without a user message between them. Each round costs one run. The limit in item 9 stops a coordinator that never finishes.

Two threads that wait for each other no longer block, because neither has an open run. The check for wait cycles is removed. An older build refused a wait that would close a cycle, so its parked calls form none.

A sender can get several runs for requests that end at different times. An agent that needs all answers ends its turn again until the last one arrives.

The sidebar does not show the failure of a request run while its thread still awaits an outcome that nothing holds back, or a background wait that will continue it. The failure stays in the timeline and reaches the requesting thread as the outcome of its request.

A request run that pauses at a usage limit holds back the outcomes of its thread until the user acts.

If the recipient is archived after its answer was queued in the sender and before the sender accepted it, Harness withdraws the input and records `ThreadNotificationSkipped`. The sender does not wake, because an input ID cannot be used again.

With `notify: false` the outcome wakes nobody. The timeline and `tools.thread_status` still show its status.

If a request and a run of the user both left a background wait in the recipient, two runs now continue them. The request gets the answer of its own run. Waits of two requests can still share one run, as ADR-0118 describes.

A follow-up that an older build queued runs once without the coordination tools, because it has no `mayCoordinate`.

After a downgrade and a new upgrade, the server adds the missing `request_waits` row for each call that the older build parked. Two limits remain. A sender can wake once for an `unavailable` outcome, because the older build closed such a request without a notification. If the older build already ended the parked call of a request with `notify: false`, its outcome wakes nobody.

The upgrade also skips a `wait_thread` call that the older build saved but never started. If its request has `notify: false` and the user continues the run, the call ends as not run after a restart, and the outcome wakes nobody. The agent sees the result of that call and can read the status with `tools.thread_status`.

If the trigger of `request_waits` is missing, the next start removes the rows that events have settled and adds the missing ones. The events do not record an archive, so a restored sender can then wake for a request from before it was archived.

A message still cannot enter a run that is working. It queues until that run ends. A one-way [notice](0130-send-one-way-notices-between-threads.md) reaches a live run at its next step, but it is not a message: it carries no request, gets no answer and wakes nobody.

## References

- Authority and waits: [`run-authority.ts`](../../../packages/agent-loop/src/run-authority.ts) and [`request-waits.ts`](../../../packages/agent-loop/src/request-waits.ts)
- Delivery: [`thread-requests.ts`](../../../apps/server/src/thread-requests.ts), [`request-delivery.ts`](../../../apps/server/src/request-delivery.ts), [`outcome-delivery.ts`](../../../apps/server/src/outcome-delivery.ts) and [`completion-batch.ts`](../../../apps/server/src/completion-batch.ts)
- Tests: [wakes](../../../apps/server/src/coordinator-wakes.test.ts), [outcomes and authority](../../../apps/server/src/sender-outcomes.test.ts) and the [eval case](../../evals/cases/waiting.ts) `thread-answer`
- Design references, without copied text or code:
  - T3 Code at [`f57a389b`](https://github.com/pingdotgg/t3code/blob/f57a389bc1f5d5661c0ba7ef099fde97b76ce662/packages/contracts/src/orchestratorMcp.ts) (MIT), with its [thread management](https://github.com/pingdotgg/t3code/blob/f57a389bc1f5d5661c0ba7ef099fde97b76ce662/apps/server/src/orchestration-v2/ThreadManagementService.ts), for delegated work that wakes its parent and for bounded waits.
  - n8n Werk at [`0a1b3c7e`](https://github.com/n8n-io/werk/blob/0a1b3c7e93caa48e6bd532df26f1a753989b92bc/packages/host/src/bots/bot-handoff.ts) (Apache-2.0) for a handoff whose answer arrives as a later message, and for limits on repeated handoffs.

## Notes

- 2026-12-28: [ADR-0130](0130-send-one-way-notices-between-threads.md) adds one-way notices, which can reach a live run. A notice is not input, so it neither holds nor releases an outcome, also not after a change of the provider account. Item 6 still holds: a run that the request of another thread started may not send requests. It may send notices.
