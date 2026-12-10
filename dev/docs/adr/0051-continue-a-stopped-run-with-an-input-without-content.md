# ADR-0051: Continue a stopped run with an input without content

**Date:** 2026-12-10

**Status:** Accepted

## Context

A user who cancels a run, or whose run pauses or fails, often wants the agent to pick up where it stopped. The browser required text or an image for every input, so the user had to type a filler message such as "continue". That message entered the model context as a user request.

The CLI already continues an open run without input through `FollowThread` with `resume`. A cancelled run is closed, so only new input can start the next run. The t3code browser shows a play button after an interrupted run that starts a turn without a message.

## Decision

A continuation is an input that carries no text, attachments, mentions, or answer. The thread history records it as `InputQueued` with `continuation: true`, and the model receives a run note instead of a user message.

1. `SubmitThreadInput` accepts `continuation: true` only with empty text and no attachments, mentions, or answer. Without the flag, input still needs text or an attachment.
2. `AgentLoop.requestContinuation` commits the continuation with interrupt delivery. A pending question rejects it as `InvalidInput`. A repeated input ID returns the saved receipt, and the receipt match compares the flag.
3. The loop accepts the continuation like other input. An open run, such as a paused or failed run, continues with it. Without an open run, a new run starts.
4. The request projection, the compaction summary, and `recall` show the continuation as the run note "The user asked you to continue. Pick up the work where the last run stopped."
5. The thread view shows a `RunContinued` entry where the continuation was accepted, instead of a user message.
6. The browser composer shows a Continue button in place of Send when the draft is empty and the thread is not running, has no pending question, is not a worker, and either failed or ends its timeline with a run stop. Enter on the empty draft sends the same continuation. An open run also keeps Stop.

## Alternatives considered

- **Send the text "Continue" as a user message.** It needs no server change, but the timeline and the model context would show a request the user never typed.
- **Continue only open runs through `FollowThread`.** A cancelled run is closed, so the most common case after Stop would stay unsupported.

## Consequences

Older servers reject a continuation as invalid input, and older readers ignore the unknown field and read an empty input. A compaction does not hold a continuation note before its cut like a user message of the compacting run. The summary keeps it as a run note excerpt. The CLI keeps its continuation of open runs and sends no continuation input.

## References

- [ADR-0012](0012-run-the-agent-loop-item-by-item.md) defines interrupt delivery.
- [ADR-0024](0024-record-event-times-and-run-pauses.md) defines run pauses and failed ends.
- [`thread-input.ts`](../../../packages/agent-loop/src/thread-input.ts) commits the continuation.
- [`run-continuation.ts`](../../../apps/web/src/workspace/run-continuation.ts) decides when the browser offers it.
- [`agent-loop.test.ts`](../../../packages/agent-loop/src/agent-loop.test.ts) covers the model request after a cancelled run.
- [t3code `ComposerPrimaryActions.tsx`](https://github.com/pingdotgg/t3code/blob/2de4d34308/apps/web/src/components/chat/ComposerPrimaryActions.tsx) is the design reference. No code was copied.
