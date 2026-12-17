# ADR-0075: Record model attempts and response outcomes

**Date:** 2026-12-16

**Status:** Accepted

## Context

Providers distinguish a normal stop from a refusal, a deadline, an interruption and an output limit. A closed assistant message can be commentary before a tool. A run can span several requests, and a process can exit before the first item arrives. Finding the last text in a run cannot distinguish these cases.

## Decision

Providers report the outcome of one response. The agent loop owns the decision and records it with the outcome in the existing thread history. This extends [ADR-0057](0057-recover-from-committed-response-decisions.md).

1. Before calling the provider, commit `ResponseStarted` with the run and response IDs, selected settings, resolved provider if known and the attempt number in the current retry budget. A cancelled retry wait does not start a request. The event records local intent, not proof of remote execution.
2. A provider terminal report commits `ResponseEnded` with the outcome, usage and decision. Distinguish normal completion and stop sequences from unfinished work. Continue for closed calls even at an output limit. Without a call, a tool-use stop is not evidence of completion. A refusal, unknown outcome, expired deadline or provider interruption gives a typed failure, not an automatic retry or a successful answer. A new user interrupt still takes precedence.
3. Without a terminal report, record `ResponseFailed` for a provider error or `ResponseInterrupted` for steering or cancellation. Recovery marks an unmatched start as interrupted by restart before dispatching a replacement. Do not retire a scheduled quota resume on start or on that recovery marker alone.
4. Project final text only from the terminal response of a successful run. Reject tool responses. Prefer explicitly final parts, in order. Otherwise use unphased text from that response. Never fall back to earlier progress. Timeline and worker replies use the same projection. Notification SQL uses its boundaries and accepted outcomes.
5. Preserve recognized message phases on closed items and replay them where supported. Missing phases, outcomes and start markers are valid in older histories. No backfill or second log is needed.

## Alternatives considered

- **Derive success from the presence of text.** Refusals and truncated answers can both contain text. A reasoning-only response can follow a progress update.
- **Store the whole wire exchange.** It duplicates history and can retain sensitive provider diagnostics. Store the normalized outcome and at most a bounded machine code for unknown reasons.
- **Restart an in-flight call with the same identity.** A local record cannot prove whether the previous request ran remotely. Each new dispatch gets its own response ID.

## Consequences

Each dispatched model request adds a durable write before inference. Readers must understand the new events before opening a newly written history. A failed start write prevents dispatch. Recovery cannot guarantee exactly-once inference. The retry budget and the treatment of interrupted tools remain as in [ADR-0021](0021-retry-transient-model-request-failures.md) and [ADR-0012](0012-run-the-agent-loop-item-by-item.md).

## References

- [Thread events](../../../packages/contracts/src/thread-event.ts)
- [Response lifecycle](../../../packages/agent-loop/src/response-lifecycle.ts)
- [Final answer](../../../packages/agent-loop/src/final-answer.ts)
