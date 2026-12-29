# ADR-0133: Continue interrupted runs when the server starts

**Date:** 2026-12-29

**Status:** Accepted

**Amends:** the restart rules of [ADR-0021](0021-retry-transient-model-request-failures.md), which treated a restart as a user action, and the prompt of [ADR-0070](0070-show-desktop-updates-through-a-preload-bridge.md)

## Context

The loop commits every closed item before its effect, and a second `run` call continues an open run without running a stored tool call again, as [ADR-0012](0012-run-the-agent-loop-item-by-item.md) states. After a restart the server made that call only for coordinators with open tasks, background waits, thread requests and scheduled quota resumes. Any other open run showed as failed until the user chose Retry. A crash or an update therefore stopped the work of every active thread.

The history cannot tell a crash from a quit. In both cases the run stays open without an event.

## Decision

After the local server publishes its address, it continues the runs that the last server left open. A run that was active when the user quit waits for the user.

1. The server lists the threads before it accepts work, so a run that opens later is not a candidate. It looks at coordinators and side chats that are not archived, read-only, in setup or in a removed project. It continues a run whose status is `RunInterrupted`. A pause, a pending question, a cancellation and a run that waits for a worker or a thread keep their own rules. A run with an unread worker reply or thread result belongs to the scheduler that delivers it. A run that only thread requests or their outcomes started belongs to the request tracker, which checks its permission again.
2. The last event of the thread must be at most one hour old.
3. The run continues through the path of a scheduled quota resume. No input is added, and the run keeps its account and its authority. A tool call without a result receives an interrupted result, so the model knows that the call may have had an effect.
4. `thread_run_resumes` counts the attempts for the last accepted input or answer of the thread. The server commits an attempt before it continues the run and stops after five. A launch that fails before it publishes its address uses none. A new input or answer starts a new count. Retry in the browser sends such an input.
5. When the user quits, the server holds the interrupted runs of item 1 while it closes, after no execution can accept input or commit another event. A hold ends with the next input or answer. The schedulers for worker replies and thread results respect it too. The packaged desktop app sends `quit` over the private pipe before the pipe closes. A server started in a terminal treats SIGINT and SIGTERM as a quit, with or without `--quiet`. When the service manager reports the process as its registered service, or cannot answer, SIGTERM does not count, because service managers stop it that way. A closed pipe without `quit` is a crash.
6. An update, a failed desktop, and a service that is installed, restarted, stopped or uninstalled do not count as a quit.

## Alternatives considered

- **Record an event when the user quits.** Every reader of the history would have to know an event that matters only to the next start.
- **Continue every open run without a limit.** A run that crashes the server, or that asks to restart it, would repeat forever.
- **Reset the count when the run makes progress.** A run can make progress and crash the server again on each start.
- **Adopt the log, inbox and leases of n8n Werk.** They serve several servers and devices on one thread. One local server owns every Harness thread, as [ADR-0114](0114-scope-thread-authority-to-the-local-server.md) states.

## Consequences

Work continues after a crash or an update without the user. The model request that was open is sent again, and the provider can charge for both.

An update also uses an attempt, so the fifth restart within one input is the last that continues the run. A single tool call that ran for more than an hour before the crash leaves its run to the user.

A coordinator that waits for workers, and a run that a thread request started, still continue after a quit, as before this decision. A server that is killed before it finishes closing leaves no hold, so its runs continue. The development launcher of the desktop app does not send `quit`, so its runs continue on the next start.

## References

- [`interrupted-runs.ts`](../../../apps/server/src/interrupted-runs.ts) finds, counts and holds the runs.
- [`desktop-server.ts`](../../../apps/desktop/src/desktop-server.ts) receives `quit`.
- [n8n Werk `durable-threads.md` at `b9ef943`](https://github.com/n8n-io/werk/blob/b9ef943ddd25a2ba56c6e187b63a6273bae310a9/docs/design/durable-threads.md) (Apache-2.0), the design reference for the limit, the age and the difference between a quit and a crash. No code was copied.
