# ADR-0102: Own run transitions in a resident kernel

**Date:** 2026-12-23

**Status:** Proposed

## Context

The agent loop must make the same decision from a live response and from a history read after restart. The application also needs to submit input, withdraw it or cancel a run while the provider, a tool or a worker is busy. Splitting decisions between two implementations would require keeping their projections, recovery rules and transaction boundaries in sync.

A receipt proves that a write committed. It does not prove that the run still owns the thread. Another writer can cancel the run before a tool acquires its lock or while the provider releases its session.

## Decision

Use one TypeScript and Effect kernel in the Bun process. Keep its commands and replies typed and local. Do not start a separate process or serialize a second copy of the history for decisions.

### Ownership

| Owner | Responsibility |
| --- | --- |
| [Server](../../../apps/server/src/thread-attempt.ts) | Authenticate, resolve the workspace and model, acquire thread locks, schedule attempts, deliver input receipts and forward live updates |
| [Agent loop](../../../packages/agent-loop/src/agent-loop.ts) | Bind the provider, tools, memory, directories, attachments, cells and observers to the kernel |
| [Agent kernel](../../../packages/agent-loop/src/agent-kernel.ts) | Order commands per thread, own the attempt, identify prior input, commit new input and signal cancellation |
| [Run kernel](../../../packages/agent-loop/src/run-kernel.ts) | Recover, assemble and authorize requests, consume results, collect worker replies, retry, park, resume and end |
| [Thread store](../../../packages/agent-loop/src/thread-store.ts) | Maintain the committed history and the owner's staged view, enforce barriers, confirm writes and invalidate stale predictions |
| [Database workers](../../../packages/agent-loop/src/thread-database.ts) | Run blocking SQLite work, assign sequences, commit groups, return receipts and maintain the WAL |
| [Cell executor](../../../packages/agent-loop/src/code-mode-cells.ts) | Isolate QuickJS in WebAssembly, forward nested calls and return cell results and changes to stored values |

Resident means that the process keeps state between decisions. A scoped loop owns its thread controls and paused runs. The database scope owns shared readers, the writer and the bounded history cache. A thread lock still excludes a second normal executor across processes. No database-wide decision lock serializes unrelated threads.

### Commands and transitions

1. Under the thread lock the server calls `beginAttempt`. The kernel registers a commit observer. It may stage a submission that will run immediately, but the server acknowledges it only from the committed receipt. A held submission and an ordinary `submit` wait for the commit. Reusing an input ID requires the same submission.
2. The kernel takes one runner permit per thread. The shorter command gate orders input, withdrawal, cancellation and phase changes. A provider stream, retry wait, tool execution or provider session release does not hold that gate. Cancellation records the stop before signaling live work and joins the run outside the gate.
3. [Run decisions](../../../packages/agent-loop/src/run-decision.ts) select input, continue, park or end. [Request preparation](../../../packages/agent-loop/src/run-request.ts) uses the projected history and the current instructions, memory and model. The kernel waits for the durable prefix and checks the active run before dispatch. After a retry wait or a reported history change it reads the history again and rebuilds the request and tool bindings. It preserves the response identity and does not accept the same input twice.
4. The [response runner](../../../packages/agent-loop/src/run-response.ts) consumes provider events. Text deltas remain ephemeral. The [tool pipeline](../../../packages/agent-loop/src/tool-pipeline.ts) validates calls and takes the tool lock. Before invoking an effect it confirms the start and checks the active run. A tool that defers its external action through the commit callback checks again there. An external effect already authorized is not a SQLite transaction and cannot be rolled back by a later cancellation.
5. Before publishing a [wait](../../../packages/agent-loop/src/run-waits.ts), the kernel settles the prefix and releases the provider session. It then checks the stop signal under the gate. The writer tests the active run in the transaction that publishes the question, delegation or message. A refused publication closes the calls without creating a wait. Answers, worker replies and acceptance of interrupt input into an existing run also require the active run.
6. At the end, the owner commits the final decision only against the expected cursor. If the cursor moved, the kernel reads the history and decides again. An outstanding question or worker call survives restart without a live runner. A cancelled run cannot consume a later input as its own continuation.

### State and persistence

SQLite event rows, retained output, cell values and journal projections remain the durable contract. There is no second log. [History lineage](../../../packages/agent-loop/src/history-lineage.ts) lets projections advance from a known prefix. Replacing that prefix invalidates dependent state. An owner may prepare work from staged events but may not expose them as committed. [ADR-0105](0105-stage-run-events-between-barriers.md) defines the barriers, failure handling and crash window. Without a database worker or owner the same decisions run with synchronous confirmation of each append.

The provider adapter owns authentication, transport and wire formatting. A provider session or cached serialization can be discarded. Neither is evidence that a run is active or that a memory entry remains visible.

## Alternatives considered

- **A second decision engine through a native addon.** It needs its own protocol, lifecycle, distribution and equivalence checks. A second storage coordinator would also have to implement the same staging and recovery rules.
- **One transaction per turn.** A tool can change an external resource before its start is durable.
- **One permit across the whole turn.** A slow provider or tool could prevent the user from stopping it.

## Consequences

There is one implementation of run decisions. Changing the cell evaluator, provider transport or SQLite worker does not require switching decision engines. The application still owns cross-process admission and the scheduling of worker threads. The kernel owns what a committed worker result means for its coordinator.

A process exit can discard staged work since the last barrier. Recovery uses only committed facts and cannot guarantee exactly-once external effects. The [authorization tests](../../../packages/agent-loop/src/run-authorization.test.ts), [restart tests](../../../packages/agent-loop/src/agent-loop-restart.test.ts) and [staged cancellation tests](../../../packages/agent-loop/src/staged-cancellation.test.ts) exercise these boundaries.
