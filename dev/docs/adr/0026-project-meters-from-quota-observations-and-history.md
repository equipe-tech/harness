# ADR-0026: Project meters from quota observations and history

**Date:** 2026-12-05

**Status:** Accepted

**Issue:** [Harness #61](https://github.com/equipe-tech/harness/issues/61)

## Context

The shell needs context and quota meters. Request tokens measure model usage, not how much of a subscription allowance has been spent. Codex sends quota windows in HTTP headers. Claude Code 2.1.337 sends them in `rate_limit_event` and can omit the event when it reuses a process.

## Decision

The quota ledger keeps one observation per provider, account, and window in the thread database. The providers emit normalized `QuotaObserved` events, and the agent loop writes them independently of thread history. A missing or malformed window does not update the ledger. The newest observation wins even if writes arrive out of order. Each provider chooses whether to include an account key. The agent loop and ledger treat the provider and account keys as opaque, as required by [ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md).

Codex records the account that served the request and identifies windows by their duration in minutes. The thread uses its most recent account binding. Before its first binding, it uses the same projection as `GetNewChat`, which selects the account from the current Codex sign-in. Claude Code does not report an account identity, so its windows use the provider's anonymous slot and their names from the wire. Harness cannot distinguish Claude account switches within this slot.

An observation stays valid until its reported reset time. The reader chooses the unexpired window with the highest used percentage and returns its `observedAt` time in epoch milliseconds. A fresh Claude launch can replace the anonymous observation when it reports the same window. Claude timestamps the report when it reads the CLI frame, before a parked process queues it for another response. A response without quota leaves the observation and reset unchanged. `WatchThread` compares each polled quota with the last value it sent, so it removes expired quota even when no thread event changes.

Thread detail uses the same estimate, thread settings, and tool definitions as history compaction. It reports context as a whole percent capped at 100 and omits it until the thread has a completed response. Either meter can be absent independently. The RPCs never include an account identifier in the meter payload.

## Alternatives considered

- **Write observations to thread history.** A subscription window can be shared by many threads. Selecting a window would require finding and comparing events across those threads, and compaction does not need the quota values.
- **Estimate quota from tokens.** Request usage cannot reveal subscription limits, reset times, or usage outside Harness.
- **Expire observations after 15 minutes.** A reused Claude process can omit quota updates for the rest of the session. This limit would hide valid quota during a session and after idle time.

## Consequences

The CLI and server share the ledger across processes. The ledger creates its table, and the thread store creates a partial index on account binding events. Both check the schema before taking a write lock and recheck it inside the transaction. The detail and its revision seek the latest binding through the index instead of scanning the thread history. Quota is optional. If the runtime cannot open the quota ledger, it logs the failure and runs without recording quota. If a quota lookup fails, the RPC omits that quota without failing the read. Claude can show an unknown quota until its provider emits another event.

## References

- [ADR-0013](0013-compact-the-history-without-a-model-request.md)
- [ADR-0015](0015-retire-interrupted-claude-processes-and-accept-late-overage.md)
- [ADR-0018](0018-bind-each-run-to-its-provider-account.md)
- [Quota ledger](../../../packages/agent-loop/src/quota-ledger.ts)
