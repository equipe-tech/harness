# ADR-0056: Resume the coordinator on worker questions

**Date:** 2026-12-11

**Status:** Accepted. The batch wait for ordinary completions is superseded by [ADR-0102](0102-stop-workers-and-resume-on-each-reply.md).

**Supersedes:** item 4 and the wait rules in items 7, 11, and 15 of [ADR-0033](0033-route-worker-questions-and-messages-through-the-coordinator.md). Amends its worker call limit and input invariant.

## Context

One worker may need a short answer before it can start while another works for minutes. Waiting for every call in the batch delays the question. Both providers need a result for each tool call before the next response, and a worker reply must stay tool output, not become user input.

## Decision

Resume the same coordinator run for a new worker question even when other calls are pending. Keep the batch wait for ordinary completions.

1. The server checks both worker histories and replies already committed by the coordinator. A new question can wake the coordinator once. A pending question to the user takes precedence. The user's answer lets the coordinator address waiting workers without waiting for the others. A paused coordinator requires an explicit retry.
2. For the model request only, each pending worker call gets a result that says the worker is still working. It creates no event, closes no task, and changes no input ID. The actual result replaces it at the original call in subsequent requests. A run note points to updated results without repeating their contents.
3. Compaction retains the response containing a pending call, an unanswered worker question, or a reply that the coordinator has not seen. A provider session with a different history prefix cannot be reused.
4. A worker with a pending call cannot take another message. Pending calls count against the limit on new worker calls. An answer that no longer has a pending question at delivery fails without submitting a new input.
5. A coordinator that finishes its response without dispatching more work parks while calls remain pending. Cancellation still closes all open tasks and records one cancelled result per pending call.

## Alternatives considered

- **Wait for the batch.** A worker question can block on unrelated work.
- **Commit a running result and send the final reply in a note.** This loses the tool result boundary and requires another durable delivery path.
- **Use a second coordinator run.** Two runs could answer the same question or make conflicting decisions.

## Consequences

The event format and worker delivery keys stay unchanged. Questions can cost additional model requests, and replacing a temporary result can reduce provider cache reuse. A question that arrives during a coordinator response waits for a response boundary. The model still decides what to answer or whether to ask the user.

## References

- [Worker reply collection](../../../packages/agent-loop/src/task-delegation.ts) and [server reconciliation](../../../apps/server/src/delegated-tasks.ts).
- [Request history](../../../packages/agent-loop/src/tool-history.ts) and [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md).

## Notes

- 2026-12-22: [ADR-0102](0102-stop-workers-and-resume-on-each-reply.md) supersedes the batch wait. Each completion and each `Interrupt` input resume the coordinator. It amends item 5: `stop_worker` also closes a pending call with a cancelled result.
