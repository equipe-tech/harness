# Harness

Harness is an orchestration tool. It drives the native coding agents that a user already runs, such as Claude Code, and lets them work as a team on a project.

## Agents and providers

**Provider**:
A native coding agent that Harness drives, such as Claude Code or Codex, with its own loop, tools, and sessions.
_Avoid_: Harness, agent harness, engine

**Agent**:
A provider at work on one thread.
_Avoid_: Bot, model

**Capability**:
A behavior that a provider declares it supports, such as resuming a session or rolling back a conversation.
_Avoid_: Feature flag

## Work and conversation

**Project**:
A workspace that Harness manages, rooted at one directory on the machine.
_Avoid_: Repository, workspace

**Worktree**:
A separate Git checkout of a project that one or more threads use instead of the main checkout.

**Thread**:
The durable conversation and work history of one agent in a project. It outlives any provider process.
_Avoid_: Chat, session, conversation

**Run**:
One cycle in a thread, from an input to the end of the agent's response.
_Avoid_: Turn, request

**Turn item**:
One entry that a run adds to a thread, such as a message, a command, a file change, or an approval request.
_Avoid_: Event, block, part

**Approval request**:
A question from an agent that only a user can answer, such as permission to run a command.
_Avoid_: Prompt, permission

## Native sessions

**Provider session**:
One running connection to a provider that can serve runs.
_Avoid_: Process, runtime

**Provider thread**:
One native conversation inside a provider, which a thread uses to hold the provider's own memory.
_Avoid_: Native thread, session ID

**Handoff**:
The history of a thread delivered to a provider thread that has not seen it yet.
_Avoid_: Replay, sync, context transfer

## Coordination

**Coordinator**:
An agent that splits work into tasks and assigns them to workers.
_Avoid_: Orchestrator, parent, lead

**Worker**:
An agent that works on one dispatch and reports its result.
_Avoid_: Subagent, child

**Task**:
A unit of work that a coordinator assigns, which can depend on other tasks.
_Avoid_: Job, ticket

**Dispatch**:
One attempt to complete a task in a worker thread. A new attempt is a new dispatch.
_Avoid_: Assignment, execution, retry

**Mailbox**:
The inbox of one thread, which holds the messages addressed to it in order.
_Avoid_: Queue, inbox

**Message**:
A typed note from one thread to another, such as a question, a reply, or a result.
_Avoid_: Event, notification
