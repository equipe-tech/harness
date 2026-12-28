# ADR-0018: Bind each run to its provider account

**Date:** 2026-12-03

**Status:** Accepted

**Issue:** [#10](https://github.com/equipe-tech/harness/issues/10)

## Context

The Codex provider reads the current ChatGPT credential for each model request. A run makes several requests, and each one replays the committed history and tool results.
If an operator switches ChatGPT accounts while a tool runs, the next request of the same run sends that history to the new account. No user input authorized that transfer.
The 401 retry check in the provider protects one HTTP request, not the boundary between two model requests. After a restart, the loop continues an active run with the same run ID, so an in-memory binding would not survive.
[ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) makes the thread history the only record of a conversation.

## Decision

The thread history records the provider account that serves each run. The provider refuses a request for a run that another account started.

1. `ModelRequest.account` carries the account bound to the run, or none for the first request of a run.
2. Without a bound account, a provider that has accounts emits `AccountBound` before it sends the request. The loop commits a `ProviderAccountBound` event for the run before it reads further from the stream.
3. With a bound account, the provider requests the credential of that account. If another account is saved, the response fails with `ProviderError` and the reason `AccountChanged` before any refresh or send. The same failure applies when 401 recovery finds another account.
4. On `AccountChanged`, the loop commits `ProviderAccountChanged` and `RunEnded`, then returns the error.
5. Input queued after the latest `ProviderAccountChanged` authorizes another account, also when Harness queues it for an outcome or the end of a background wait. Until it arrives, pending input queued before the change starts no run, even after a restart.
6. The authorized run carries all pending input. Input that the stopped request accepted stays in the history, so the authorized run also sends it. The provider binds that run to the current account.

## Invariants

- No model request of a run goes to an account other than the account that served its first request, including after a restart.
- A run that stops on an account change ends, so a restart does not retry it.
- Input queued before an account change never starts a run under the new account by itself.

## Contract

- `ThreadEvent` gains `ProviderAccountBound` with `runId` and `account`, and `ProviderAccountChanged` with `runId`.
- `ProviderEvent` gains `AccountBound` with `account`.
- `ProviderError` gains the reason `AccountChanged`.

## Alternatives considered

- **Keep the binding in provider memory.** A restart loses it, and the next request after the restart would go to the current account.
- **Store the binding in a provider-owned file.** It would be a second record beside the thread history, and the provider does not know when a run ends, so it could not remove entries.
- **Keep the run active after an account change.** Switching back would resume the run, but a stopped run would fail again on every restart until a cancel. A new input is a clearer authorization.

## Consequences

A thread can contain runs that different accounts served. A new run after an account change sends the full thread history to the new account, because input queued after the change authorized it.
The Claude provider does not report an account yet, so its runs have no binding. A Claude account change during a run is not detected.
The account ID is stored in the thread database. It identifies an account but grants no access.

## References

- [ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md), [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md), and [ADR-0016](0016-store-chatgpt-credentials-in-the-os-credential-store.md).
- [Model provider contract](../../../packages/agent-loop/src/model-provider.ts) and [Codex provider](../../../packages/provider-codex/src/provider-codex.ts).
- [Codex agent loop tests](../../../packages/provider-codex/test/agent-loop.test.ts).

## Notes

- 2026-12-28: The new input does not have to come from the user. The outcome of a [thread request](0129-wake-the-sender-of-a-thread-request.md) and the end of a [background wait](0117-keep-background-waits-in-the-database.md) also count if Harness queues their input after the change. They can therefore start a run on the new account, which sends it the full thread history. Input from before the change still never starts work by itself.
