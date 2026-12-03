# ADR-0009: Own the agent loop and call providers as models

**Date:** 2026-12-02

**Status:** Accepted

**Supersedes:** [ADR-0004](0004-drive-providers-through-structured-adapters.md)

## Context

[ADR-0004](0004-drive-providers-through-structured-adapters.md) proposed to drive native agents, such as Claude Code, through structured adapters.
Each native agent then keeps its own loop, tools, prompt, history, compaction, and permissions. Harness would coordinate several agents that it does not control, and each one needs a bridge to reach orchestration.
pi runs one agent loop for every model. Its `openai-codex` provider calls the ChatGPT backend with the user's ChatGPT sign-in.
`pi-claude-cli` makes Claude a model of that loop: the official `claude` CLI signs in and calls the API, and pi keeps the prompt, the tools, the history, and compaction.
Users want to work through the Claude and ChatGPT subscriptions that they already pay for.

## Decision

Harness runs its own agent loop, and a provider only turns a model request into a streamed assistant message.

1. The agent loop owns the system prompt, the tool set, tool execution, approvals, the thread history, compaction, and retries.
2. A model request carries the system prompt, the messages, the tool definitions, the thinking level, and the speed. A response streams text, thinking, and tool calls, and ends with one stop reason and the usage.
3. A provider declares its models and their capabilities, such as images or thinking levels. The loop never branches on a provider name.
4. The Claude provider runs `claude -p` with `stream-json` input and output through the Effect `ChildProcessSpawner` service, with the Bun implementation from `@effect/platform-bun`. It never uses the Agent SDK.
5. Harness disables the CLI's own agent: its prompt, built-in tools, settings sources, `CLAUDE.md` discovery, slash commands, compaction, retries, and session persistence.
6. The CLI offers Harness tools through an in-band MCP server on its control channel. A held `tools/call` must match a `tool_use` block that the process streamed.
7. The Claude provider removes every variable that would move the CLI off the subscription, such as API keys and `ANTHROPIC_BASE_URL`. Harness never reads, copies, or refreshes Claude credentials.
8. A Claude call that the CLI reports as charged to usage credits ends the run with an error, unless the user allows it.
9. The Codex provider calls the OpenAI Responses API on the ChatGPT backend with a ChatGPT OAuth sign-in that Harness owns.
10. Claude is the first provider, and Codex is the second. Both are Harness code on Effect, with no runtime dependency on pi packages.

## Alternatives considered

- **Drive native agents, as in [ADR-0004](0004-drive-providers-through-structured-adapters.md).** Each agent keeps a separate loop, tool set, and history. Orchestration needs a CLI bridge, and a provider switch loses context.
- **Claude Agent SDK.** It is a commercial dependency, documents Node only, and wraps the same CLI with its own agent enabled.
- **pi packages as libraries.** `pi-ai` and `pi-agent-core` are MIT and already work, but they are not built on Effect and would add a second model for state, failures, and concurrency.
- **Claude OAuth tokens sent directly to the API.** Harness would extract credentials that Claude Code owns. `pi-claude-cli` keeps the official CLI as the only owner of the sign-in.

## Consequences

Harness builds the coding tools, approvals, compaction, and retry policy itself.
One history and one tool set serve every model, so a thread can switch models and providers between runs.
The Claude provider depends on parts of the CLI protocol that are not documented, such as the in-band MCP server and history import. It requires a minimum CLI version, a probe of the real CLI, and tests against a stub CLI.
Each live Claude process holds about 500 MB, according to `pi-claude-cli`. A process pool bounds the count.
The Codex provider depends on a ChatGPT backend that is not a public API and can change without notice.
This amends the dependency rule of [ADR-0001](0001-build-on-effect-and-effect-ui.md): `@effect/platform-bun` replaces the Agent SDK as a proposed dependency.

## Later decision

2026-12-03: [ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md) sets the policy that the agent loop runs tools without approvals. The loop still owns tool execution and would own approvals if a later decision adds them.

## References

- `pi-claude-cli` context policy: [`docs/CONTEXT-POLICY.md` at `b410260`](https://github.com/dmmulroy/pi-claude-cli/blob/b4102609d865b688cb2885e0c7dd73a3206f9b67/docs/CONTEXT-POLICY.md).
- `pi-claude-cli` launch and environment: [`src/claude-cli.ts`](https://github.com/dmmulroy/pi-claude-cli/blob/b4102609d865b688cb2885e0c7dd73a3206f9b67/src/claude-cli.ts) and [`src/subscription-env.ts`](https://github.com/dmmulroy/pi-claude-cli/blob/b4102609d865b688cb2885e0c7dd73a3206f9b67/src/subscription-env.ts) at `b410260`.
- `pi-claude-cli` in-band MCP server: [`src/mcp-inband.ts` at `b410260`](https://github.com/dmmulroy/pi-claude-cli/blob/b4102609d865b688cb2885e0c7dd73a3206f9b67/src/mcp-inband.ts).
- pi agent loop: [`packages/agent/src/agent-loop.ts` at `d1b37c4`](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/agent/src/agent-loop.ts).
- pi Codex provider: [`packages/ai/src/api/openai-codex-responses.ts`](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/api/openai-codex-responses.ts) and [`packages/ai/src/auth/oauth/openai-codex.ts`](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/auth/oauth/openai-codex.ts) at `d1b37c4`.
