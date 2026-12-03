# ADR-0015: Retire interrupted Claude processes and accept a late overage

**Date:** 2026-12-02

**Status:** Proposed

## Context

[ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) reuses a provider session only when the history extends the prefix that the session acknowledged. [ADR-0012](0012-run-the-agent-loop-item-by-item.md) makes an interrupt the default delivery of user input and leaves the safety of interrupt reuse to a real CLI probe. [ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md) ends a run when the CLI reports a call charged to usage credits.

The probe ran Claude Code 2.1.332 with Haiku 4.5. After an interrupt, the same process could answer again. The CLI recorded an assistant block that had not closed before the interrupt, and Harness had no history item for that block.

The CLI reports an overage in a `rate_limit_event` after the charged call. The probe recorded one such event across two API responses in one tool round, so the event does not follow every response.

## Decision

1. On interrupt, the Claude provider sends the CLI interrupt request and retires the process. The next request starts a new process that imports the committed history.
2. The provider continues a parked process across tool rounds without a usage credit opt-in. Before it sends tool results, it checks the overage reports already read. A recorded overage without an opt-in sends no tool result, fails the response, and ends the run.
3. The provider accepts that an overage reported after the tool results can allow one more charged call before the run stops.

## Alternatives considered

- **Reuse the process after an interrupt.** The next request skips a launch and an import, but the CLI history then holds text that Harness discarded.
- **Reuse the process when the CLI's recorded content matches the committed items.** A streamed assistant record does not prove the prefix that the CLI will send on its next call. This option waits until the CLI exposes that prefix, including thinking and pending tool calls.
- **Restart the process after every tool round without an opt-in.** Each round pays a launch and a full history import. Draining the old process only catches an overage reported within its 500 ms drain.
- **Wait for a `rate_limit_event` before the tool results.** The CLI does not send one for every response, so the wait can stall the run.

## Consequences

With Claude, every interrupt pays a process launch and a history import. A user message during a response, the default input mode, has that cost. A cheaper interrupt needs a CLI that exposes its recorded prefix.

Tool rounds keep the live process and its prompt cache. A user who has not opted in to usage credits can pay for one more call than the guard allows.

## References

- [ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md), [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md), and [ADR-0012](0012-run-the-agent-loop-item-by-item.md).
- [Claude CLI probe](../../../packages/provider-claude/scripts/probe.ts).
- [`pi-claude-cli` usage credits guard at `b410260`](https://github.com/dmmulroy/pi-claude-cli/blob/b4102609d865b688cb2885e0c7dd73a3206f9b67/src/usage-credits.ts).
