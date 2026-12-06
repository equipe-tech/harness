# ADR-0006: Commit orchestration state before side effects

**Date:** 2026-12-02

**Status:** Superseded by [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md)

## Context

The server records state and starts provider work. A crash between the two leaves a run that the database marks as active but no provider runs, or provider work that the database never recorded.
Clients and agents retry requests after timeouts, so the same request can arrive twice.
T3 Code decides state changes without I/O, commits them with pending side effects in one transaction, and runs the side effects afterward.

## Decision

The server commits every state change and its side-effect intent in one SQLite transaction, and a worker performs the side effects after the commit.

1. A command is a request to change state. A pure decider turns a command and the current state into events and side-effect intents, without I/O.
2. One transaction appends the events, updates the read models, stores a command receipt, and enqueues the side effects in an outbox.
3. The server publishes events to subscribers only after the commit, in sequence order.
4. A command receipt makes a retried command return its first result. IDs derived from the command ID keep retries from creating duplicates.
5. A worker claims side effects in order per thread. It reports each result back as a new command.
6. Each side effect declares whether it is bound to a provider process. After a crash, the server cancels process-bound side effects and requeues the rest. Tool call intents are never requeued: [ADR-0012](0012-run-the-agent-loop-item-by-item.md) retires them with a result.
7. The database is SQLite through `@effect/sql-sqlite-bun`, in WAL mode.

## Invariants

- No external I/O runs inside a decider or a transaction.
- An acknowledged command means that intent is committed, not that its side effects finished.
- Read models are the source of truth. The event log can keep a bounded window.

## Alternatives considered

- **Write state and start work in the same code path.** A crash between them leaves zombie runs.
- **Effect Workflow or Effect Cluster for durable execution.** They solve distribution across machines, which one local server does not need.
- **PostgreSQL.** A local tool needs an embedded database with no service to run.

## Consequences

Every state change goes through a command, which costs more code than direct writes.
Recovery after a crash is a defined procedure instead of manual repair.
`@effect/sql-sqlite-bun` is a new runtime dependency.

## References

- [ADR-0007](0007-coordinate-agents-through-tasks-dispatches-and-mailboxes.md).
- T3 Code durable intent: [`docs/internals/01_architecture.md` at `0353e27`](https://github.com/pingdotgg/t3code/blob/0353e276be35d8ab1a84d0d009db8c5bb7388cdd/docs/internals/01_architecture.md#durable-intent-and-side-effects).
