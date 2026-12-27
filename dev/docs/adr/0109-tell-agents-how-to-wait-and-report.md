# ADR-0109: Tell agents how to wait and report

**Date:** 2026-12-24

**Status:** Accepted

## Context

`background_command` with `completion: "resume"` lets a coordinator end its turn and continue when a command exits. Nothing in the system prompt said so. The code mode declarations list that tool without its description, because its signature is too long, so a model learned about `resume` only if it asked `api("background_command")`. The description of `exec_command` pointed to polling instead.

The server continues only a coordinator. A worker could start a command with `resume`, end its turn and never wake.

A worker also took the system prompt of its coordinator without any text about its own position. Eta at [`2883c779`](https://github.com/0xfe-project/eta/blob/2883c77907dc08e43974087e47a3158f3f02a12c/packages/eta-harness/src/prompts/platform.ts) states its waiting rule in the prompt for the same reason, and briefs the agent that executes a task.

## Decision

Harness states the rules of its own runtime in the system prompt, in every project, and the tool enforces the rule that a model can break.

1. The base prompt tells a coordinator to start long waits with `background_command`, `resume` and a timeout, and then to end its turn.
2. The server appends a brief to the system prompt of every new worker. It says that the worker cannot see the conversation of its coordinator, that `ask` reaches the coordinator, and that the final message is the result. A worker with a shell also reads that it must wait within its turn. The instructions of a role follow the brief.
3. `background_command` refuses `resume` in a worker thread before it starts the command. The agent loop passes the role of the thread to the tool. Input IDs do not decide it, because a client chooses them.
4. A successful `resume` start returns `next`, which tells the agent to end its turn. It also names the cases without a wake: a stopped command, and a later run that fails or is cancelled.

## Alternatives considered

- **Only change the tool descriptions.** The model does not see them until it asks for them.
- **Wake workers too.** A task ends with the run of its worker. Keeping it open across runs changes the delegation contract.
- **Add a declarative watch tool, as Eta does.** A shell command already covers the wait. A wait that survives a restart, or that follows pull request events, needs its own decision.

## Consequences

Every request of a new thread carries a few more sentences, which the prompt cache absorbs. The catalog saves the prompt at creation, so existing threads keep the old one. The refusal and `next` apply to every thread.

A background command still ends with the server. An agent that waits on it does not wake after a restart.

## References

- [ADR-0014](0014-work-through-code-mode.md), [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md), [ADR-0101](0101-give-workers-a-role.md), and [ADR-0105](0105-track-pull-requests-beside-the-thread-history.md)
- [`project-prompt.ts`](../../../packages/thread-runtime/src/project-prompt.ts), [`worker-role.ts`](../../../packages/agent-loop/src/worker-role.ts), and [`command-tools.ts`](../../../packages/tools/src/command-tools.ts)

## Notes

- 2026-12-27: Harness replaces the system prompt of the provider, so the [base prompt](../../../packages/thread-runtime/src/base-prompt.ts) now also covers how to work, outside services, delegation, threads, pull requests and the final message. The waiting rule of item 1 did not change. A worker inherits the text, which tells it to follow its brief instead of the coordinator sections.
