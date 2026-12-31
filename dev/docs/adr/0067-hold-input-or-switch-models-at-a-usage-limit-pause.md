# ADR-0067: Hold input or switch models at a usage limit pause

**Date:** 2026-12-15

**Status:** Accepted

**Issue:** [Harness PR 188](https://github.com/equipe-tech/harness/pull/188)

## Context

A coordinator run pauses when its bound account reaches a usage limit. The user can schedule a continuation after the blocking windows reset. Before this decision, a new message started a run at once and replaced the pause, so the scheduled continuation became stale. The only way to keep working before the reset was to wait or to change the model manually and send a new message.

## Decision

While a continuation is scheduled, the server holds new user messages behind it. The usage limit band can also continue the paused run on a model from another connected provider.

1. A client message for a thread with a valid schedule is queued without a run. The pause stays current while only queued or withdrawn inputs follow it. Answers and continuations are never held.
2. The scheduled continuation starts the bound run. The loop then consumes the held messages in order.
3. Cancelling the schedule starts a run for any held messages.
4. `ContinueWithModel` validates the model settings, cancels the run only if it is still at that pause, and removes the schedule of that pause. It then confirms that no newer run followed, changes the thread model, and queues a continuation that records the model. A switch refused before or at the cancel changes neither the run nor its schedule. A repeated input ID returns without a second continuation. The current model is rejected.
5. The timeline lists held messages after the history with `queued`, and `RunContinued` carries the event time and the model of a switch.

## Alternatives considered

- **Reject messages while a continuation is scheduled.** The user loses the message or must retype it after the reset.
- **Send the message on the paused account at once.** The provider rejects it for the same limit and the schedule becomes stale.
- **Continue on another account of the same provider.** Account rotation already covers this case before the run pauses.

## Consequences

A held message appears in the conversation with its planned send time, and it is not sent until the reset or a cancellation. The other-provider choice follows the model picker order and the default model, and it keeps the thinking level and speed when the target supports them. A switch changes the thread model for later runs as well. Held messages are not attached to a model switch, so the switched run consumes them as ordinary queued inputs.

## References

- [Quota resume schedule](../../../apps/server/src/quota-resume.ts)
- [Usage limit pause projection](../../../apps/server/src/quota-pause.ts)
- [Usage limit band](../../../apps/web/src/workspace/components/QuotaResume.ts)
- [Server tests](../../../apps/server/src/quota-resume.test.ts)
