# ADR-0021: Retry transient model request failures in the agent loop

**Date:** 2026-12-04

**Status:** Accepted

## Context

[ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md) gives the retry policy to the agent loop.
[ADR-0012](0012-run-the-agent-loop-item-by-item.md) item 8 states that a failed model request is retried from the committed history.
Only a second `run` call does that today. Every provider failure ends `run` with the error, except the first context overflow of [ADR-0013](0013-compact-the-history-without-a-model-request.md).

No other layer retries a transient failure.
The Claude provider starts the CLI with `CLAUDE_CODE_MAX_RETRIES=0`. The Codex provider repeats a request once, after a credential refresh that follows HTTP 401.

Three `ProviderError` reasons cover both transient and terminal failures, so the loop cannot decide from the reason.

| Reason | Transient failure | Terminal failure with the same reason |
| --- | --- | --- |
| `ProviderUnavailable` | HTTP 5xx from the ChatGPT backend | HTTP 403, a plan without Codex access, a missing Claude CLI, a refused history import |
| `RateLimited` | HTTP 429, `rate_limit_exceeded` | `usage_limit_reached` |
| `StreamFailed` | A failed response without a known code, a response that the content filter stopped | `insufficient_quota`, `billing_hard_limit_reached` |

Three references handle the same failures.

- **Tardigrade** retries a provider error that `effect/ai` marks as retryable, a stream that stalls, and a stream that ends early. It waits a random part of 2 seconds, then of 8 seconds. It follows a wait that the provider requests up to 30 seconds and fails above that. It records each retry as an event with the attempt and the absolute time of the next attempt. It collects a whole response before it records anything, so a failed attempt leaves no output.
- **Codex** treats a reached usage limit, an exhausted quota, and a policy rejection of the request as terminal. It retries a rate limit, an overloaded server, a response that the content filter stopped, and a failed response without a known code. It reads a requested wait from the `Retry-After` header or from the error message.
- **`effect/ai`** separates a rate limit from an exhausted quota, and an internal provider error from an authentication failure and a content policy rejection.

Harness differs from Tardigrade in one fact that shapes the decision.
The agent loop commits each closed item and runs its tool call while the response streams, so a failed response can leave items and tool results in the history.

## Decision

The agent loop retries a model request that fails for a transient reason. A retry is a new model request from the committed history.
A provider reports the failure and never retries a transient failure itself.

1. **Reasons.** A provider reports a transient failure and a terminal failure with different reasons. `ProviderError` gains `ProviderFailed` and `UsageLimitReached`. A known terminal code wins over an HTTP status, so HTTP 429 with a usage limit code is `UsageLimitReached`. The [contract](#contract) lists the reasons that the loop retries.
2. **Retry.** A retry is a new model request with a new response ID. The closed items and the tool results of the failed response stay in the history, and an open item is discarded, as ADR-0012 items 7 and 8 state. The loop waits for the started tool calls of the failed response before it retries.
3. **Budget.** At most three retries follow one another. A response that ends resets the count. A failure for a retried reason after the third retry ends `run` with the error, and the run stays open. A failure for another reason keeps its path at every attempt: `BillingRestricted` and `AccountChanged` end the run, and item 8 covers a context overflow.
4. **Wait.** The loop waits before each retry. The steps are 2, 8, and 30 seconds, and the wait is a random time between half of the step and the whole step.
5. **Requested wait.** `ProviderError` can carry the wait that the provider requested. The loop then waits that time instead of the step. A requested wait above 60 seconds ends `run` with the error at once and commits no event, even when interrupt input waits.
6. **Event.** The loop commits a `ResponseRetryScheduled` event before the wait. The event holds the run, the failed response, the reason, the number of the retry, and the planned time of the next model request. The loop waits until that time. Interrupt input can bring the request forward, and a cancel can prevent it.
7. **Input and cancel.** A cancel ends the wait and the run. Interrupt input ends the wait, and the next model request carries the input at once. A retry that already carries new interrupt input does not wait. The count stays in each case. Follow-up input waits for the end of the run, as ADR-0012 states.
8. **Context overflow.** A context overflow keeps the path of ADR-0013 item 11. It is not a retry and does not change the count. A retry of the repeated request does not allow a second compaction, so a second overflow still fails the run.
9. **Restart.** The count and the wait belong to one `run` call. After a restart, or on a new `run` call for an open run, the loop sends the next model request at once and starts a new count. A run that ended still needs new input.

## Invariants

- At most three retries happen between two ended responses of one `run` call.
- Every retry has one `ResponseRetryScheduled` event before its model request.
- A retry never runs a stored tool call again and never removes a stored item.
- The loop never retries a failure whose reason is not in the contract.

## Contract

| Reason | Meaning | Retried |
| --- | --- | --- |
| `TransportFailed` | The provider could not be reached, or its response could not be read | Yes |
| `ProviderFailed` | The provider failed the request on its side, such as HTTP 5xx | Yes |
| `RateLimited` | The provider rejected the request for its rate, such as HTTP 429 | Yes |
| `StreamFailed` | The provider reported a failed response without a terminal cause | Yes |
| `MissingResponseEnd` | The stream ended before the response did | Yes |
| `InactivityTimeout` | The provider sent nothing for the inactivity limit | Yes |
| `UsageLimitReached` | The plan or the quota of the account has no usage left | No |
| `ProviderUnavailable` | The provider cannot serve the account or the request until a person acts | No |
| Every other reason | Unchanged | No |

| Event | Committed when |
| --- | --- |
| `ResponseRetryScheduled` | A model request failed for a retried reason, the budget allows a retry, and a requested wait is at most 60 seconds, before the wait |

## Alternatives considered

- **Retry inside each provider.** Each provider would repeat the wait, the budget, and the rules for input and cancel. The loop could not record a retry or end a wait for input.
- **The retries of the Claude CLI.** The loop would see no failure and no wait, an interrupt could not end a wait, and the Codex provider has no equivalent.
- **Repeat the same request and discard the failed response, as in Tardigrade.** Tool calls of the failed response already ran, so their effects would have no record. ADR-0012 rejected this for the same reason.
- **A retryable flag on `ProviderError`.** The provider would then own a part of the policy. A reason states what happened, and the loop decides.
- **Keep the count and the wait across a restart, as in Tardigrade.** The loop would need an event for a failure that ends `run`, to tell a spent budget from a crash during a wait. A restart is a user action today, and the outbox of [ADR-0006](0006-commit-orchestration-state-before-side-effects.md) will own automated restarts.
- **More retries or longer waits.** A person waits at the terminal. A failure that lasts longer than the budget should reach that person as a failure.

## Consequences

A short provider failure no longer ends a run.
A failure that lasts reaches the user after at most 40 seconds of waits, or up to 180 seconds when the provider requests waits. The time of each request adds to these bounds.
A retry after a failed response with output continues from that output, so the model can repeat text that a discarded open item already streamed. A client that showed those deltas must handle the repeat.
Each retry sends the request again, and a provider can charge for a request that failed.
A Claude retry starts a new CLI process and imports the history, as [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) states.
The Codex provider reports a failed response with an unknown code as `StreamFailed`, so the loop also retries a policy rejection of the request.
No general event records a failure that ends `run`. An account change still commits `ProviderAccountChanged` and `RunEnded`, and a billing restriction still commits `RunEnded`. The server of [ADR-0003](0003-run-agents-through-one-local-server.md) needs a general event before a client can read another failure from the history.
The steps, the budget, and the limit for a requested wait are tuning choices in the owning module.

## Later clarification

2026-12-04: The Claude provider reads the terminal reason, API error code, and HTTP status from failed CLI results. A subscription usage limit is `UsageLimitReached` even with HTTP 429, so the loop does not retry it. HTTP 408 request timeouts and HTTP 409 lock timeouts remain eligible for retry. An unclassified result remains `StreamFailed`. The CLI does not expose `Retry-After` in its result. The [failure probe](../../../packages/provider-claude/scripts/failure-probe.ts) checks these fields with the real CLI. The CLI can repeat a request internally even when the agent loop does not retry it.

2026-12-04: When the API stream is cut, Claude Code 2.1.337 does not fail. It closes the open blocks, sends `message_stop` without a `message_delta` that carries a stop reason, adds its own user message, and starts a second model request. The Claude provider fails such a response with `TransportFailed` and retires the process. It reports a content block as closed only when a later block starts or the `message_delta` carries the stop reason. A delta for another block or a `message_delta` without a stop reason confirms nothing. A block that the cut ended is therefore an open item of a failed response and never enters the history. A complete block that ends just before the cut is discarded with it.

2026-12-05: [ADR-0024](0024-record-event-times-and-run-pauses.md) records `RunPaused` when `run` returns an error that leaves a run open. A billing restriction or account change records the failure on `RunEnded`. Neither changes retry scheduling.

2026-12-16: [ADR-0076](0076-resume-scheduled-retries-and-decide-run-completion-from-history.md) replaces item 9. The loop reads the count and the planned time from the run history, so a restart keeps both, and the server continues a run whose retry was pending at its planned time.

## References

- [ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md), [ADR-0012](0012-run-the-agent-loop-item-by-item.md), and [ADR-0013](0013-compact-the-history-without-a-model-request.md).
- Tardigrade retry decision and policy: [`packages/agent/src/services/model-retry.ts`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/packages/agent/src/services/model-retry.ts), [`packages/model/src/stream/policy.ts`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/packages/model/src/stream/policy.ts), and [`packages/model/src/stream/retry.ts`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/packages/model/src/stream/retry.ts) at `12818f8`.
- Tardigrade `RetryScheduled` event: [`packages/core/src/runtime/events.ts` at `12818f8`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/packages/core/src/runtime/events.ts).
- Tardigrade response collection: [`packages/agent/src/services/model-stream.ts` at `12818f8`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/packages/agent/src/services/model-stream.ts).
- Codex failure classes and requested waits: [`codex-rs/codex-api/src/sse/responses_error.rs`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/codex-api/src/sse/responses_error.rs), [`codex-rs/codex-api/src/error.rs`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/codex-api/src/error.rs), and `retry_policy` in [`codex-rs/protocol/src/error.rs`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/protocol/src/error.rs) at `d67d903`.
- `effect/ai` failure reasons: [`packages/effect/src/ai/AiError.ts` at `effect@4.2.0`](https://github.com/Effect-TS/effect/blob/b16fde22dd9ade441a56c0b05006b171cf3a31a8/packages/effect/src/ai/AiError.ts).
