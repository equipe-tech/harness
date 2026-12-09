# ADR-0043: Hold a sleep inhibitor while executions run

**Date:** 2026-12-09

**Status:** Accepted

## Context

An agent run can last many minutes without user input. If the machine idle-sleeps during a run, the provider stream, the cells, and the command sessions stop until the machine wakes, and a long run can fail or stall.

The local server owns every execution, as [ADR-0003](0003-run-agents-through-one-local-server.md) requires, so the server knows when work runs. `ThreadExecution` wraps each run in `trackThreadRun`, the span that publishes the thread activity file and that the live status reads. macOS ships `caffeinate`, and Linux with systemd ships `systemd-inhibit`. Both hold a sleep assertion for as long as their process runs.

## Decision

The server holds an operating system sleep inhibitor while at least one execution runs, and releases it 60 seconds after the last execution ends.

1. `ThreadExecution` counts the executions inside `trackThreadRun` and exposes `working`, a stream that is true while the count is above zero. The count includes a run that waits to retry a model request. It excludes a pending user question, the hold after a provider failure, and command sessions that outlive a run. A coordinator that waits on its workers counts through the workers' own executions.
2. When `working` turns true, the server starts one inhibitor process. When it turns false, the server waits 60 seconds before it stops the process. A run that starts inside that grace keeps the same process.
3. On macOS the inhibitor is `caffeinate -i -w <server pid>`. On Linux it is `systemd-inhibit --what=sleep --mode=block tail --pid=<server pid> -f /dev/null`. Both processes exit when the server process ends, including after a crash. Other platforms hold nothing.
4. If the inhibitor fails to start or exits, the server logs a warning and starts it again with an exponential backoff from 5 seconds, capped at 10 minutes. A keep-awake failure never fails the server.
5. Only `harness server` holds the inhibitor. The preview server never starts it.

## Alternatives considered

- **Project active runs from the database and follow an event cursor.** T3 Code reads a run projection and replays events after a cursor. Harness has no such projection, and the server already knows each execution in memory, so a database read would add a second source of truth and a retry loop for reads.
- **A user setting to turn the hold off.** The inhibitor blocks only idle sleep, so closing the lid and choosing Sleep still sleep the machine. A setting would add a stored preference and a stream to watch for a choice with no remaining need.

## Consequences

A machine with active agent work stays awake while the user is away. Closing the lid or choosing Sleep still sleeps the machine and pauses the work.

The hold lasts up to 60 seconds after the last execution ends, so a run that queues another run does not let the machine sleep in between.

On Linux the inhibitor needs systemd-logind. Without it, the server logs a warning and retries at most every 10 minutes, and the machine can sleep. Windows and WSL hold nothing, because Harness supports only macOS and Linux.

## References

- [ADR-0003](0003-run-agents-through-one-local-server.md) makes the server the only executor.
- [ADR-0023](0023-park-runs-for-user-questions.md) releases execution resources for a user question.
- [`thread-execution.ts`](../../../apps/server/src/thread-execution.ts) counts the executions.
- [`keep-awake.ts`](../../../apps/server/src/keep-awake.ts) holds the inhibitor.
- [T3 Code `KeepAwake.ts` at `c4c0b71`](https://github.com/pingdotgg/t3code/blob/c4c0b716c2e144c3f8a0ddedd4dbe8a0d19fd616/apps/server/src/background/KeepAwake.ts), the source of the release grace and the inhibitor commands.
