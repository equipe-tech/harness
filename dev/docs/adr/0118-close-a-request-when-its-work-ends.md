# ADR-0118: Close a request when its work ends

**Date:** 2026-12-25

**Status:** Accepted

**Amends:** "Collect the outcome" and cancellation in [ADR-0107](0107-coordinate-independent-threads-through-requests.md), and the consequence for thread requests in [ADR-0117](0117-keep-background-waits-in-the-database.md)

## Context

A recipient starts its tests with `background_command` and `completion: "resume"`, writes "Waiting for the tests" and ends its run. A request closed at the first stop of its bound run, so the sender got that sentence as the final answer with the status `completed`. The real report came from a later run and never reached the sender.

Harness tells every coordinator to end its turn for a long wait. The early close is therefore the normal case, not a mistake of the recipient.

## Decision

A request follows its bound run and every run that continues it after a [background wait](0117-keep-background-waits-in-the-database.md). It closes at the first stop that leaves no such wait.

### Find the continuation

1. A run that ends successfully records in `RunEnded.waits` the waits that the thread still holds. Each entry has the ID of the wait and the run that started it. The append commits only if the rows are still the ones that it records. Otherwise the agent loop reads them again. A cancelled wait and the end of the run therefore have one durable order.
2. The request is held when at least one of these waits belongs to one of its runs. Waits of other runs do not count.
3. The follow-up input of a wait already lists the IDs that it reports. The run that accepts an input with an ID of the request is the continuation. Neither order nor text decides it.
4. The rule repeats for each continuation. The answer is that of the last run, and `targetRun` names it.

If one follow-up reports the waits of two requests, both requests follow that run and get its answer. The same applies to a wait that a run of the user left behind: the run that continues both gives one answer, and the sender gets it. From then on the request is shared, and its sender can no longer cancel it.

### Close a request without a continuation

| What happens during the wait | Status |
| --- | --- |
| The user stops the command or cancels the watch | `cancelled` |
| The follow-up is withdrawn | `cancelled` |
| The wait ends while the [deciding run](0129-wake-the-sender-of-a-thread-request.md#the-wake) of the recipient has failed or was cancelled, so Harness does not continue it | `cancelled` |
| A later run reads the result, stops the command or cancels the watch | `cancelled` |
| The user sends a message and a run accepts it | `taken_over` |
| The user answers a question of another run in the recipient | `taken_over` |
| The recipient is archived or deleted, or collaboration is turned off | `unavailable` |
| The continuation fails, pauses or is cancelled | That status |

None of these outcomes has an answer. The interim text of the run is not the result.

A user message during the wait is a takeover, although the wait goes on. The later answer can depend on that message, and ADR-0107 keeps the conversation of the user private. The follow-up still arrives in the recipient. A request of another sender is not a takeover. It can run during the wait, and the first request stays open.

The server calls a wait lost only if its row is gone and the history that it reads afterwards still shows no continuation. The trigger deletes the row in the transaction that accepts the follow-up, so one of the two always shows the truth. The same check runs after a restart. If the continuation itself was interrupted by the restart, the server resumes it as it resumes a bound run.

An agent that stops its own command gives up the wait. The `stop` action now deletes the row at once, like reading the result does. A run that stops its command and then ends has its final answer.

### Show the wait

`ThreadRequestProgress` keeps the status `running` and gains `waitingFor`, the names of the waits. The timeline of the sender and `tools.thread_status` show them. `waiting` keeps its meaning of a question for the user, and only that status releases a parked `wait_thread`.

### Cancel and limit

- `cancel_thread_request` during the wait stops the commands and cancels the watches that hold the request, under ownership of the recipient. Like every cancellation, it claims that ownership without waiting for it and changes nothing if the claim fails. One transaction checks the access of the sender and deletes the rows, so the recipient is not continued. Only then the commands and checks stop. It changes nothing for a shared request, because the wait or the run also belongs to other work. It also changes nothing while another run owns the recipient, while a user message is queued, or when a follow-up is already saved.
- A held request keeps its slot in the limits of eight per sender and 32 per project. It is outstanding work, and a wait has a deadline or ends with its command. The sender can cancel the request to free the slot.
- Wait cycles need no new rule. A run that the user did not start cannot wait for a thread, and a user run in the recipient closes the held request.

## Invariants

- One request has at most one outcome, and the sender gets it at most once. Progress never wakes the sender.
- A recorded outcome never changes, also if the recipient continues later.
- No request stays open for a wait whose row is gone.

## Alternatives considered

- **Compare the rows with the end of the run in the reconciler.** A wait can disappear before the server looks. The request would then close as `completed` with the interim text.
- **Close the request and send a second outcome later.** The sender would act on the first one. Every consumer would need to handle a correction.
- **Let the recipient mark its answer as interim.** The model can forget it. Harness already knows that a wait exists.
- **Send the interim text as progress.** It wakes the sender or adds text that nobody asked for. The names of the waits are enough to follow the work.
- **Release the slot during the wait.** A sender could then collect any number of open requests.

## Consequences

A sender can stay parked in `wait_thread` as long as the wait lasts, up to seven days for a watch. The run holds no provider, and the user can still stop it. With `notify` the sender ends its run instead.

An open request still prevents the completion of both threads, now also during the wait. The user stops the command or cancels the watch first, or archives the recipient.

A request that shares its work keeps its slot until that work ends, because one sender cannot stop it.

A run that fails because the provider account changed now records the change and its end in one append. A history with only the change closes the request as `failed`.

If the user cancels a watch while the run that started it is still active, the row is gone before the run ends. The request then closes with the answer of that run.

Old histories have no `waits` and keep their outcomes. An older build ignores the new fields and opens the histories. It closes a held request at once with the interim answer, as before.

## References

- [`thread-requests.ts`](../../../packages/agent-loop/src/thread-requests.ts), [`run-end.ts`](../../../packages/agent-loop/src/run-end.ts), [`request-progress.ts`](../../../apps/server/src/request-progress.ts) and [`request-wait-cancellation.ts`](../../../apps/server/src/request-wait-cancellation.ts)
- [Request tests across waits](../../../apps/server/src/request-background-waits.test.ts)

## Notes

- 2026-12-27: [ADR-0129](0129-wake-the-sender-of-a-thread-request.md) removes the parked sender and the check for wait cycles. The sender ends its run and wakes with the outcome, and a question in the recipient does not wake it. Work shares a follow-up only when it has the same authority. A wait of a request and a wait of a user run therefore continue in separate runs.
- 2026-12-28: A run of another request that fails or that its sender cancels in the recipient no longer closes a held request as `cancelled`. The wait still continues the recipient, and the sender gets the answer of that run. If the user stops that run, the wait is dropped when it ends, and the held request closes as `cancelled` as before.
- 2026-12-30: If a recipient leaves a [room](0137-share-a-room-between-the-threads-of-a-group.md) or the room closes while it listens, its room watch is cancelled. If this was the last wait holding the request and no follow-up was queued, the request closes as `cancelled`.
