# ADR-0004: Drive providers through structured adapters

**Date:** 2026-12-02

**Status:** Superseded by [ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md)

## Context

A provider can run in a terminal, where Harness sees only screen output, or through a structured protocol that reports messages, tool calls, and approvals as data.
Orca starts from the terminal and infers agent state from hooks, screen text, and window titles.
T3 Code starts from structured protocols and renders a timeline of turn items.
Harness needs reliable run state for coordination and a timeline that the Effect UI client can render.

## Decision

Harness drives each provider through a structured adapter, and v1 ships one adapter for Claude Code.

1. A provider adapter translates one native protocol into Harness operations and a common stream of updates. Orchestration and clients never branch on a provider name.
2. An adapter declares its capabilities, such as resume, fork, steer, and rollback. Orchestration degrades when a capability is absent and never emulates it.
3. An adapter emits whole turn items, not raw text deltas. It coalesces streaming text before it emits an update.
4. Every run ends with one terminal update: completed, interrupted, or failed with a classified reason, such as a usage limit.
5. The Claude Code adapter uses `@anthropic-ai/claude-agent-sdk`, which starts the user's own Claude Code. Harness resells no tokens and uses the user's sign-in.
6. An embedded terminal is not part of v1. Its renderer is a later decision.

## Alternatives considered

- **Terminal first, as in Orca.** Agent state then depends on hooks and screen heuristics, and the timeline needs a second integration.
- **Claude Code `stream-json` output without the SDK.** It duplicates the process and permission handling that the SDK maintains.
- **Several providers in v1.** Codex through `codex app-server` and generic ACP agents are next. One adapter first proves the boundary.

## Consequences

The Agent SDK is a runtime dependency under Anthropic's commercial terms, not an open-source license. This amends the single-dependency rule of [ADR-0001](0001-build-on-effect-and-effect-ui.md).
The SDK documents Node. Bun support must be proven with the real provider before the adapter is accepted.
Raw terminal access to a provider is unavailable until the terminal decision.
Adding Codex requires a second adapter, not a change to orchestration.

## References

- T3 Code provider rules: [`docs/internals/03_providers.md` at `0353e27`](https://github.com/pingdotgg/t3code/blob/0353e276be35d8ab1a84d0d009db8c5bb7388cdd/docs/internals/03_providers.md).
- T3 Code adapter interface: [`packages/provider-core/src/server/ProviderAdapter.ts` at `0353e27`](https://github.com/pingdotgg/t3code/blob/0353e276be35d8ab1a84d0d009db8c5bb7388cdd/packages/provider-core/src/server/ProviderAdapter.ts).
- `@anthropic-ai/claude-agent-sdk` 0.3.334.
