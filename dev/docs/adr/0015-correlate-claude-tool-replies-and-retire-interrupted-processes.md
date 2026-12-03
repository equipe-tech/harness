# ADR-0015: Correlate Claude tool replies and retire interrupted processes

**Date:** 2026-12-02

**Status:** Proposed

## Context

[ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md) puts tool execution in the agent loop. [ADR-0012](0012-run-the-agent-loop-item-by-item.md) starts a tool when its block closes and leaves the safety of interrupt reuse to a real CLI probe.

With Claude Code 2.1.332 and Haiku 4.5, two tool blocks in one response closed before `message_stop`. The first MCP request arrived before `message_stop`. The CLI ignored an unsolicited tool result, used both correlated replies, and kept at most one MCP request outstanding in each of two runs. The second MCP request did not arrive during a 1,250 ms hold of the first reply. These runs did not test out-of-order replies on the real CLI.

After an interrupt, the same process could answer again, but the CLI emitted an assistant record for a block that had not closed before the interrupt. Harness had no corresponding history item. Reusing that process would violate the prefix requirement in [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md).

## Decision

Keep completed tool results until they can answer a matching MCP request. Retire a Claude process after an interrupt and rebuild the next process from Harness history.

1. Start tool execution at `content_block_stop`. Do not wait for the MCP request or for other tool blocks.
2. Correlate `tools/call` with the streamed tool call before replying. Do not expect every `tools/call` in the response to arrive before replying to the first one.
3. On interrupt, send the CLI interrupt request, discard the process, and keep only the items that the agent loop committed.

## Alternatives considered

- **Write a tool result before `tools/call`.** The CLI ignored the unmatched control reply. Wait for the control request, not to start the tool, but to answer it.
- **Reuse the process after an interrupt.** The next request can start without a process launch, but the CLI may have recorded text that Harness discarded.

## Consequences

Tools can run in parallel even when the CLI requests their results in sequence. The provider must support that sequence without waiting for every MCP request. An interrupt pays for a new process and history import. A faster follow-up alone does not prove that reuse is safe.

## References

- [ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md), [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md), and [ADR-0012](0012-run-the-agent-loop-item-by-item.md).
- [Claude CLI probe](../../../packages/provider-claude/scripts/probe.ts).
