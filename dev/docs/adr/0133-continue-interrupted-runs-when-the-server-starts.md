# ADR-0133: Continue interrupted runs when the server starts

**Date:** 2026-12-29

**Status:** Accepted

**Amends:** the restart rules of [ADR-0021](0021-retry-transient-model-request-failures.md), which treated a restart as a user action, and the prompt of [ADR-0070](0070-show-desktop-updates-through-a-preload-bridge.md)

## Context

The loop commits every closed item before its effect, and a second `run` call continues an open run without running a stored tool call again, as [ADR-0012](0012-run-the-agent-loop-item-by-item.md) states. After a restart the server made that call only for coordinators with open tasks, background waits, thread requests and scheduled quota resumes. Any other open run showed as failed until the user chose Retry. A crash or an update therefore stopped the work of every active thread.

The history cannot tell a crash from a quit. In both cases the run stays open without an event.

## Decision

When the local server starts, it continues the runs that the last server left open. A run that was active when the user quit waits for the user.

1. The server looks at coordinators and side chats that are not archived, read-only, in setup or in a removed project. It continues a run whose status is `RunInterrupted`. A pause, a pending question, a cancellation and a run that waits for a worker or a thread keep their own rules.
2. The last event of the thread must be at most one hour old.
3. The run continues through the path of a scheduled quota resume. No input is added, and the run keeps its account and its authority. A tool call without a result receives an interrupted result, so the model knows that the call may have had an effect.
4. `thread_run_resumes` counts the attempts for the last accepted input or answer of the thread. The server commits an attempt before it continues the run and stops after five. A new input or answer starts a new count. Retry in the browser sends such an input.
5. When the user quits, the server spends all attempts of the runs that are active at that moment. Quitting the packaged desktop app sends `quit` over the private pipe before the pipe closes. A foreground server does the same on SIGINT and SIGTERM. A closed pipe without that line is a crash.
6. An update, a failed desktop, and a service that is installed, restarted, stopped or uninstalled do not count as a quit.

## Alternatives considered

- **Record an event when the user quits.** Every reader of the history would have to know an event that matters only to the next start.
- **Continue every open run without a limit.** A run that crashes the server, or that asks to restart it, would repeat forever.
- **Reset the count when the run makes progress.** A run can make progress and crash the server again on each start.
- **Adopt the log, inbox and leases of n8n Werk.** They serve several servers and devices on one thread. One local server owns every Harness thread, as [ADR-0114](0114-scope-thread-authority-to-the-local-server.md) states.

## Consequences

Work continues after a crash or an update without the user. The model request that was open is sent again, and the provider can charge for both.

An update also uses an attempt, so the fifth restart within one input is the last that continues the run. A single tool call that ran for more than an hour before the crash leaves its run to the user.

A coordinator that waits for workers still continues after a quit, as before this decision. The development launcher of the desktop app does not send `quit`, so its runs continue on the next start.

## References

- [`interrupted-runs.ts`](../../../apps/server/src/interrupted-runs.ts) finds, counts and holds the runs.
- [`desktop-server.ts`](../../../apps/desktop/src/desktop-server.ts) receives `quit`.
- [n8n Werk `durable-threads.md` at `b9ef943`](https://github.com/n8n-io/werk/blob/b9ef943ddd25a2ba56c6e187b63a6273bae310a9/docs/design/durable-threads.md) (Apache-2.0), the design reference for the limit, the age and the difference between a quit and a crash. No code was copied.
