# ADR-0012: Run the agent loop item by item

**Date:** 2026-12-02

**Status:** Accepted. [ADR-0057](0057-recover-from-committed-response-decisions.md) amends response completion and recovery.

## Context

[ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md) makes the agent loop a Harness component. Three loops served as references, and they differ in four behaviors.

| Behavior | pi | Eta | Codex |
| --- | --- | --- | --- |
| Tool calls start | After the response ends | After the response ends | When each output item closes, while the response streams |
| Concurrency | Parallel, or a whole batch in order when one tool is sequential | Parallel or sequential by configuration | One read-write lock per run: parallel tools share it, other tools hold it alone |
| User input during a run | Waits for the tool batch to end | Waits for the next boundary | `InstantInterrupt` stops the response at once and makes running code mode cells yield |
| Persistence | Synchronous append per message, with no intent before effects | Asynchronous journal, flushed at the end of the run | Buffered rollout writes, flushed at the end of the run and on interrupts |

Eta also keeps a failed or cancelled response out of the history, so a later request never carries a tool call without its result.
[ADR-0006](0006-commit-orchestration-state-before-side-effects.md) already commits every state change and its side-effect intent before the effect.

## Decision

The agent loop runs each tool call as soon as its item closes, delivers user input by interrupting the response, and commits every closed item before its effect.

1. A tool call starts when its item closes in the stream: an output item for Codex, and a `tool_use` content block for Claude. The loop does not wait for the response to end.
2. Each tool declares whether it can run in parallel. A parallel tool takes a shared lock for the run, and any other tool takes the lock alone. A tool that only drives other tool calls, such as the code mode `exec` and `wait`, takes no lock.
3. After the stream ends, the loop waits for every started tool call. It then sends the next model request when a tool call ran, the provider reports unfinished work, or input waits. Otherwise the run ends.
4. Tool results enter the history in the order of their calls, whatever their completion order.
5. Input reaches a running thread in one of three delivery modes:
   - **Interrupt**, the default for user input, stops the response at once. Started tool calls finish or yield, and the next model request carries the input. During a compaction, the input waits for the compaction to finish, as [ADR-0013](0013-compact-the-history-without-a-model-request.md) states.
   - **Follow-up** waits until the run would end, then starts the next model request.
   - **Cancel** ends the run and cancels running tool calls. It also ends the live code mode cells of the run and cancels their pending nested calls. A handle that a call already returned becomes terminal, and that call keeps its one result. Command sessions keep running, as in Codex. The history receives a note that tells the model that the user cancelled, that tools may have partly run, and that command sessions may still run.
6. No tool call holds the loop longer than its yield time. A command or a code mode cell that runs longer returns a running result with a handle, and the model continues it later.
7. The history stores closed items only. An item that is still open at an interrupt, a cancel, an error, or the output limit is discarded.
8. A failed model request is retried from the committed history, so closed items and their tool results are neither lost nor repeated.
9. Each closed item commits in its own transaction through [ADR-0006](0006-commit-orchestration-state-before-side-effects.md). Streaming deltas are published to clients and never stored.
10. After a crash, queued input is delivered to the next run. Before the next model request, every stored tool call without a result receives one, and no tool call runs again:
    - A call that never started, such as a call that waited for approval, receives a result that says that a restart stopped it before it ran.
    - A call that started receives a result that says that a restart interrupted it and that it may have partly run.
    - The transaction that records the result also retires the outbox intent of the call, so the outbox never requeues it.

Mailbox messages keep the delivery rule of [ADR-0007](0007-coordinate-agents-through-tasks-dispatches-and-mailboxes.md).

## Invariants

- Every stored tool call has exactly one stored result.
- The history never holds a partial item.
- Input that the server acknowledges to a client is committed.
- A tool that cannot run in parallel never runs beside another tool of the same run.
- Interrupt input reaches the model within the yield time of the running tool calls, or when a running compaction finishes.

## Contract

| Event | Committed when |
| --- | --- |
| `InputQueued` | The server receives input, before it acknowledges the client |
| `InputAccepted` | A run boundary takes the input, in the transaction of the next model request |
| `ItemCompleted` | An item of the response closes |
| `ToolCallStarted` | Before a tool call runs, with its side-effect intent |
| `ToolCallFinished` | A tool call returns a result, an error, or a running handle |
| `RunCancelled` | A cancel ends the run |

The event names are working names. Their schemas belong to `packages/contracts`.

## Alternatives considered

- **Start tool calls after the response ends, as in pi and Eta.** It is simpler, but every tool call waits for the rest of the response.
- **Deliver input at the end of a tool batch, as in pi.** The user waits for the whole batch before the model reads the correction.
- **Discard the whole failed response, as in Eta.** Tool calls already ran during the stream, so their effects would have no record.
- **Write the history asynchronously and flush it at the end of the run, as in Eta and Codex.** A crash loses closed items and acknowledged input, and [ADR-0006](0006-commit-orchestration-state-before-side-effects.md) already commits each change.
- **A lock per file.** It allows more parallel work, but a shell command does not declare the paths that it changes.

## Consequences

The loop overlaps tool work with the rest of the response, so a run with many tool calls finishes sooner.
The loop is larger than the pi loop: it owns the lock, the delivery modes, and the commit per item.
Each provider must report when an item closes. The Claude provider reports a `tool_use` block when it closes and answers the CLI's `tools/call` when the result exists.
An interrupt stops a Claude response through the CLI's interrupt request. Whether the process stays reusable as a cache under [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) needs a test against the real CLI.
Every long tool needs a yield time and a way to continue, such as a command session or a code mode cell.
Compaction and code mode follow in [ADR-0013](0013-compact-the-history-without-a-model-request.md) and [ADR-0014](0014-work-through-code-mode.md).

## Later clarification

2026-12-03: The run lock still coordinates different tools in the same run. `apply_patch` also locks affected files against other `apply_patch` calls that share the file mutation service, including across runs and threads. This lock is not an alternative to the run lock. It does not cover commands or processes outside Harness.

2026-12-03: A tool can choose its run lock mode from validated arguments. `exec_command` and nonempty `write_stdin` calls take the exclusive lock. Empty polls take no lock. A cooperative tool marks when its side effect starts. Cancel and interrupt stop it before that boundary and request a running result after it. See [ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md).

2026-12-04: The loop now makes the retry of item 8 itself for a transient failure, and commits `ResponseRetryScheduled` before the wait. A second `run` call still continues a run that another failure left open. See [ADR-0021](0021-retry-transient-model-request-failures.md).

2026-12-06: [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md) supersedes ADR-0006 and ADR-0007. No outbox and no mailbox exist. In item 9, each closed item commits through the thread store. In item 10, recovery records the result of a stored tool call, and nothing requeues it. A delegated task reaches the coordinator as a tool result, not as a mailbox message.

2026-12-28: [ADR-0130](0130-send-one-way-notices-between-threads.md) adds a notice signal beside the interrupt of a user message. A notice never cuts the stream and cancels no staged call. The loop reads it when it builds the next request, and it never keeps a run open after its final response.

## References

- Codex sampling loop and tool dispatch at item close: [`codex-rs/core/src/session/turn.rs` at `d67d903`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/core/src/session/turn.rs).
- Codex read-write lock for tool calls: [`codex-rs/core/src/tools/parallel.rs` at `d67d903`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/core/src/tools/parallel.rs).
- Codex `InstantInterrupt`: [`codex-rs/features/src/lib.rs`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/features/src/lib.rs) and [`codex-rs/core/src/session/input_queue.rs`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/core/src/session/input_queue.rs) at `d67d903`.
- Codex cancel: `interrupt_active_cells` in [`codex-rs/core/src/tools/code_mode/mod.rs`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/core/src/tools/code_mode/mod.rs) and the history note in [`codex-rs/core/src/context/turn_aborted.rs`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/core/src/context/turn_aborted.rs) at `d67d903`.
- pi agent loop: [`packages/agent/src/agent-loop.ts` at `d1b37c4`](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/agent/src/agent-loop.ts).
- Eta runner: [`packages/eta-core/src/kernel/runner.ts` at `c179359`](https://github.com/0xfe-project/eta/blob/c1793598b1920ab13b96bb31e4e6f4fb7a7936b5/packages/eta-core/src/kernel/runner.ts).
- `pi-claude-cli` held tool calls and interrupts: [`src/claude-process.ts` at `b410260`](https://github.com/dmmulroy/pi-claude-cli/blob/b4102609d865b688cb2885e0c7dd73a3206f9b67/src/claude-process.ts).
