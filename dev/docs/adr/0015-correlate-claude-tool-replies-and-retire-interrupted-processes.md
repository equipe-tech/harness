# ADR-0015: Correlate Claude tool replies and retire interrupted processes

**Date:** 2026-12-02

**Status:** Proposed

## Context

[ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md) puts tool execution in the agent loop. [ADR-0012](0012-run-the-agent-loop-item-by-item.md) starts a tool when its block closes and leaves the safety of interrupt reuse to a real CLI probe.

With Claude Code 2.1.332 and Haiku 4.5, two tool blocks in one response closed before `message_stop`. The first MCP request arrived before `message_stop`. The CLI ignored an unsolicited tool result, used both correlated replies, and kept at most one MCP request outstanding in each of two runs. The second MCP request did not arrive during a 1,250 ms hold of the first reply. These runs did not test out-of-order replies on the real CLI.

After an interrupt, the same process could answer again, but the CLI emitted an assistant record for a block that had not closed before the interrupt. Harness had no corresponding history item. Reusing that process would violate the prefix requirement in [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md).

## Decision

Keep completed tool results until they can answer a matching MCP request. Retire a Claude process when reuse cannot preserve history or respect the usage credits policy.

1. Correlate each `tools/call` with its streamed tool call before replying. Do not require every `tools/call` before replying to the first one.
2. Emit `ResponseEnded` on a successful `result` when no MCP handoff is due, or when both `message_stop` and the first matching MCP claim have arrived. Do not wait for `rate_limit_event`. Check billing signals while the process is active or parked.
3. Without usage credit opt-in, do not reply to a held MCP request. A reply can start another model call, and the CLI can report overage after the handoff. Instead retire and drain the process. If no charge was reported, import the committed history and tool results into a replacement. If a charge was reported, return a billing error and end the run.
4. On interrupt, send the CLI interrupt request, discard the process, and keep only the items that the agent loop committed.

## Alternatives considered

- **Write a tool result before `tools/call`.** The CLI ignored the unmatched control reply. Wait for the control request, not to start the tool, but to answer it.
- **Reuse the process after an interrupt.** The next request can start without a process launch, but the CLI may have recorded text that Harness discarded.
- **Keep the process if the CLI's recorded content matches the committed items.** This could save a launch after a clean interrupt. A streamed assistant record is not proof of the prefix the CLI will use for its next call. Defer reuse until the CLI can expose that prefix, including thinking and pending tool calls, for comparison.

## Consequences

Tools can run in parallel even when the CLI requests their results in sequence. The provider must support that sequence without waiting for every MCP request. An interrupt or a tool handoff without usage credit opt-in pays for a new process and history import. The CLI does not send a billing frame for every response, so waiting for one can stall progress. A faster follow-up alone does not prove that reuse is safe.

## References

- [ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md), [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md), and [ADR-0012](0012-run-the-agent-loop-item-by-item.md).
- [Claude CLI probe](../../../packages/provider-claude/scripts/probe.ts).
