# ADR-0010: Give agents orchestration as native tools

**Date:** 2026-12-02

**Status:** Superseded by [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md)

**Supersedes:** [ADR-0005](0005-expose-orchestration-through-a-cli-and-skill.md)

## Context

[ADR-0005](0005-expose-orchestration-through-a-cli-and-skill.md) proposed a CLI and a skill because a native agent owns its tools, and Harness could reach it only through commands that the agent runs.
Under [ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md), the Harness agent loop owns the tool set.
The loop knows which thread runs each tool call, so identity no longer needs environment variables or a spawn token.

## Decision

Orchestration operations are tools of the agent loop, with the same schemas as the services behind them.

1. Orchestration tools cover tasks, dispatch reports, mailbox messages, and thread reads from [ADR-0007](0007-coordinate-agents-through-tasks-dispatches-and-mailboxes.md).
2. A tool handler calls one service method. Tasks, dispatches, and mailboxes have no logic in tool code.
3. The server derives the caller from the thread that runs the tool call. A tool argument never names the caller.
4. A thread receives only the tools of its role. A worker can report its dispatch, and only a coordinator can create tasks.
5. Every mutating tool call carries its tool call ID as the request ID, so a repeated call returns the first result.
6. The `harness` CLI remains a client of the RPC group from [ADR-0003](0003-run-agents-through-one-local-server.md) for people and scripts. Agents do not need it.

## Alternatives considered

- **A CLI and a skill, as in [ADR-0005](0005-expose-orchestration-through-a-cli-and-skill.md).** The agent parses shell output and can skip the guide. The bridge exists only because the agent loop belongs to another program.
- **A separate MCP server per thread, as in T3 Code.** Harness already offers its tools to every model. A second surface adds a transport and an identity scheme.

## Consequences

Tool schemas validate every orchestration call before it reaches a service.
Every orchestration tool counts against the request size, so the tool set per role must stay small.
A native agent outside Harness cannot join a team until a later decision adds an external surface.

## References

- [ADR-0007](0007-coordinate-agents-through-tasks-dispatches-and-mailboxes.md).
- T3 Code orchestration tools: [`apps/server/src/mcp/toolkits/orchestrator/tools.ts` at `0353e27`](https://github.com/pingdotgg/t3code/blob/0353e276be35d8ab1a84d0d009db8c5bb7388cdd/apps/server/src/mcp/toolkits/orchestrator/tools.ts).
