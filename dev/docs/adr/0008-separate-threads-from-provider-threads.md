# ADR-0008: Separate threads from provider threads

**Date:** 2026-12-02

**Status:** Superseded by [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md)

## Context

Each provider keeps its own conversation, with its own prompt cache and the file contents it has read.
A thread can outlive a provider conversation: the provider can lose or break it, a user can switch models, and later a user can switch providers.
Replaying a whole thread into a new provider conversation discards the cache and the provider's memory of the files it read.
T3 Code keeps the thread separate from each provider conversation and sends only the runs that a provider conversation has not seen.

## Decision

A thread is the durable record. A provider thread is one native conversation that serves it.

1. Harness IDs are primary. A native session ID is a reference scoped to its provider thread and is never matched globally.
2. Each provider thread records the last run that it has seen.
3. Before a run, the server sends a handoff of the runs that the provider thread has not seen. A new provider thread receives a summary of the whole thread.
4. A handoff fits a size budget. It keeps messages, commands, and results, omits reasoning and raw tool calls, and names what it omitted.
5. The server records a handoff as pending before it delivers it. An uncertain delivery starts a new provider thread instead of sending the history twice.

## Alternatives considered

- **One provider conversation per thread.** A broken or replaced conversation would lose the thread.
- **Replay the whole thread on every switch.** It pays the full token cost and discards the provider's cache.

## Consequences

In v1, with one provider, a handoff runs only when a provider thread breaks or a user starts a new one.
The same model supports Codex and model switches later without a schema change.
A handoff summary loses detail by design. An agent can read omitted items through the CLI.

## References

- [ADR-0004](0004-drive-providers-through-structured-adapters.md).
- T3 Code handoff budget: [`packages/provider-core/src/server/handoffBudget.ts` at `0353e27`](https://github.com/pingdotgg/t3code/blob/0353e276be35d8ab1a84d0d009db8c5bb7388cdd/packages/provider-core/src/server/handoffBudget.ts).
