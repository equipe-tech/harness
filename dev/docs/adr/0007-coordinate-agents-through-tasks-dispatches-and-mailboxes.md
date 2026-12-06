# ADR-0007: Coordinate agents through tasks, dispatches, and mailboxes

**Date:** 2026-12-02

**Status:** Superseded by [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md)

## Context

Agents never talk directly. Harness carries every request between them.
In an execution tree, as in T3 Code, a worker that needs an answer returns a partial result to its coordinator, and workers cannot reach each other.
In a mailbox model, as in Orca, every thread has an address, and a message waits until the recipient can take it.
A worker can also hang, get reassigned, and report late over a newer worker's result.

## Decision

Coordination uses tasks, dispatches, and a durable mailbox per thread.

1. A coordinator creates tasks. A task can depend on other tasks and becomes ready when they complete.
2. A dispatch is one attempt to complete a task in a worker thread. A reassignment creates a new dispatch and never reuses the old one.
3. A worker report names its dispatch. The server refuses a report from a dispatch that is no longer current.
4. Every thread has a mailbox. A thread can send a typed message to any thread in the same project, including a worker to a peer.
5. Before it queues or steers a message, the server authorizes the sender from the thread that runs the tool call, under [ADR-0010](0010-give-agents-orchestration-as-native-tools.md). Delivery to a thread in another project requires an explicit grant from the receiving project.
6. The server delivers a message when the recipient is idle, as the input of its next run. A sender can request delivery into the current run, and the agent loop adds the message before its next model request.
7. A delivered message stays outstanding until the recipient acknowledges it, so a crash before the acknowledgment redelivers it.
8. A worker that ends its run without a report produces an escalation message to its coordinator. Silence never triggers an automatic retry.

## Alternatives considered

- **Execution tree only.** The coordinator relays every question and becomes the bottleneck.
- **Mailbox files per agent, as in Claude Code agent teams.** Files need their own locking and cannot share a transaction with task state.
- **Effect Cluster entities as actors.** They add sharding and runner management that one machine does not need.

## Consequences

Delegation is a special case: a coordinator creates a task, the server dispatches it, and the coordinator waits for the result message.
The server owns routing, queuing, and wake-up, which adds state to recover after a crash.
Dispatch IDs fence stale workers and duplicate deliveries from outbox retries.

## References

- [ADR-0006](0006-commit-orchestration-state-before-side-effects.md).
- Orca orchestration schema: [`src/main/runtime/orchestration/db/schema` at `594fe53`](https://github.com/stablyai/orca/tree/594fe53b6e3afc3cdab79367dbd6e4c0ef7834b1/src/main/runtime/orchestration/db/schema).
