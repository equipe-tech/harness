# ADR-0120: Commit a direct call with its start

**Date:** 2026-12-26

**Status:** Accepted

**Amends:** Decision 9 of [ADR-0012](0012-run-the-agent-loop-item-by-item.md)

## Context

When the provider closes a direct Code Mode call, the loop already has the complete item. Checking the call ID and decoding the arguments of `exec` and `wait` need no I/O or run lock. Saving the item and then its start used to send the writer two requests before the tool could run.

## Decision

Commit the closed item and the start of an eligible direct call in one append, in that order. Do not wait for another provider event to fill a batch.

1. Reject a repeated call ID before writing. Use the existing run gate only to recheck cancellation and interruption and commit the pair. If an interrupt has already won and the tool yields on stop, record no start. Write a lone item and dispatch a tool outside the gate. Combine the item with its start only when the run has not been cancelled, the lock mode is fixed at `none` and the compiled decoder returns an already successful result. Never run a decoding effect to qualify a call. This includes direct thread requests, not just Code Mode. Custom preparation runs after the item commits. Unknown tools and arguments that fail schema validation get no start. A call that needs a lock saves the item before waiting and records its start under the lock.
2. Treat the pair as one member of the [writer group](0082-group-waiting-event-appends.md). Publish the events in sequence after commit. Only a reply confirming both events allows the loop to launch the prepared call. Keep the cancellation check and the interrupt policy of the tool.
3. Keep staged questions, worker calls and thread waits on their existing paths. The item does not establish the outcome of session release, authorization or checkout. A nested tool still commits its own start. The outer start is not a [cell snapshot](0071-commit-cell-values-with-success.md) or permission to [resume a checkpoint](0074-suspend-read-only-cells.md).

## Alternatives considered

- **Accept input while queuing it on an idle thread.** After a lost queue reply, a retry must distinguish work still awaiting delivery from input a run already took. Ownership is not a receipt. The run can also change before acceptance.
- **Hold items for the end of a response.** Another event may never arrive. The provider can stop or fail while a tool already needs to run. The [response decision](0057-recover-from-committed-response-decisions.md) cannot decide the run end by itself.

## Consequences

The database worker allocates consecutive sequences with one lookup for the pair. If the second insert fails, neither event survives. If the reply is lost, neither the caller nor the observer can infer success. Recovery reads the log and retires an unfinished committed start as interrupted, even if the crash preceded dispatch. It does not replay the tool. Earlier histories with just a closed item still recover as not run. No event format or schema changes.

## References

- [Tool pipeline](../../../packages/agent-loop/src/tool-pipeline.ts)
- [Direct call settlement](../../../packages/agent-loop/src/tool-call-opening.test.ts)
- [Observation and nested dispatch](../../../packages/thread-runtime/src/thread-runtime.test.ts)
- [Input receipts](../../../apps/server/src/thread-execution-receipts.test.ts)
