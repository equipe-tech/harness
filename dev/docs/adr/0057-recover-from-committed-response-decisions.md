# ADR-0057: Recover from committed response decisions

**Date:** 2026-12-11

**Status:** Accepted

## Context

A response and a run have different lifetimes. The provider can finish before the tools it requested, and the process can exit after recording usage but before closing the run. The presence of an open run alone does not mean Harness owes the provider another request. A response cut short by an output limit is not a successful answer either.

## Decision

The agent loop records its decision in `ResponseEnded`. Live execution and recovery apply the same decision to the remaining work. This amends the response boundary of [ADR-0012](0012-run-the-agent-loop-item-by-item.md) and the failed ends of [ADR-0024](0024-record-event-times-and-run-pauses.md).

1. A closed tool call or a provider reporting unfinished work means `Continue`. Otherwise an output limit means `OutputLimitReached`, and a normal stop means `End`. The decision commits with the usage, not with a later request.
2. The loop settles calls, respects cancellation and waits for pending questions and worker calls. An `End` while a sibling worker is running parks the coordinator. A worker reply that requires continuation under [ADR-0056](0056-resume-the-coordinator-on-worker-questions.md) takes precedence over that decision, as does interrupt input. A completed run with a follow-up leaves that input for a new run.
3. On recovery, the loop applies a saved decision only to its own run and only if no later input acceptance, response item, retry or provider pause has taken its place. Older events without a decision keep the previous continuation behavior.
4. An output limit without continuing work closes the run with a typed failure. Users can continue in a new run with the closed items still in history. A worker returns a failure to its coordinator without leaving a paused run that prevents archive.
5. As with the user input held by [ADR-0013](0013-compact-the-history-without-a-model-request.md), the compacting run keeps its answered questions. The entire exchange counts against the budget. The answer stays a tool result beside the original call, not prose promoted from a tool into a user message.

## Alternatives considered

- **Append the run end with every response end.** Outstanding tools, questions, worker calls and interrupt input can still require a different transition.
- **Infer completion from assistant text.** A response can contain text and a tool call, or close a text item before reaching its limit.
- **Request more output automatically.** Repeated limits could keep spending without a user decision.

## Consequences

Recovery can close a run without another provider request. This is not exactly-once inference: a crash before the response end commits can still require another request. A held question can retain large sibling results until a later run compacts. Readers must understand the new failure reason before reading a log containing it.

## References

- [Response runner](../../../packages/agent-loop/src/run-response.ts)
- [Run transitions](../../../packages/agent-loop/src/agent-loop.ts)
- [History projections](../../../packages/agent-loop/src/thread-projections.ts)
