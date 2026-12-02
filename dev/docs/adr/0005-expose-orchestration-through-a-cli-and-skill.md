# ADR-0005: Expose orchestration through a CLI and a skill

**Date:** 2026-12-02

**Status:** Superseded by [ADR-0010](0010-give-agents-orchestration-as-native-tools.md)

## Context

An agent must learn that it runs inside Harness and how to reach other agents.
T3 Code injects a per-thread MCP server whose tool schemas load into every request.
Orca exposes a CLI and installs a short skill that loads a guide matched to the CLI version.
MCP gives stricter calls. A CLI composes with shell pipelines, works with any agent that runs commands, and loads instructions only when needed.

## Decision

Agents reach orchestration through the `harness` CLI, and a skill teaches its use.

1. The CLI is a client of the server RPC surface from [ADR-0003](0003-run-agents-through-one-local-server.md). It holds no orchestration logic.
2. Harness starts each agent with environment variables that name its thread and carry a spawn token. The server derives the caller's identity from them, never from command arguments.
3. A skill stub tells the agent which executable to run and to load the guide with `harness skills get orchestration`. The CLI bundles the guide, so the guide always matches the binary.
4. The Claude Code adapter delivers the skill as a local plugin through the Agent SDK `plugins` option, without writing to the project.
5. Every CLI mutation carries a request ID. A retry with the same ID returns the first result.
6. The CLI prints JSON on request and a retry command on a recoverable failure.

## Alternatives considered

- **MCP per thread, as in T3 Code.** Calls are stricter, but every request pays for the tool schemas, and calls cannot compose in a pipeline.
- **Both MCP and the CLI.** The services allow it later. Two agent-facing surfaces double the guide and test work in v1.

## Consequences

An agent can mistype flags or skip the guide. Errors must name the fix, and the guide must stay short.
The CLI also serves people and scripts, with the same identity rules.
An MCP surface can be added later over the same services if call reliability becomes the bottleneck.

## References

- Orca orchestration skill: [`skills/orchestration/SKILL.md` at `594fe53`](https://github.com/stablyai/orca/blob/594fe53b6e3afc3cdab79367dbd6e4c0ef7834b1/skills/orchestration/SKILL.md).
- T3 Code orchestration tools: [`apps/server/src/mcp/toolkits/orchestrator/tools.ts` at `0353e27`](https://github.com/pingdotgg/t3code/blob/0353e276be35d8ab1a84d0d009db8c5bb7388cdd/apps/server/src/mcp/toolkits/orchestrator/tools.ts).
