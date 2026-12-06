# ADR-0030: Record command session closure in thread history

**Date:** 2026-12-06

**Status:** Accepted

**Issue:** [#21](https://github.com/equipe-tech/harness/issues/21)

## Context

`CommandSessions` holds command sessions in process memory. The CLI stops them when it exits. The server holds them until it exits. A thread also loses a session when it exceeds 64 sessions.
The saved tool result still reported the session as running. A direct tool result is text for the model, so the history held no structured record of a session.
A resumed model learned that a session ID was stale only when `write_stdin` failed with an unknown session.

## Decision

The thread history records when a command session opens and closes. Before each run, Harness closes the sessions that its process no longer holds.

1. `exec_command` appends `CommandSessionOpened` when it returns a running session. `write_stdin` appends `CommandSessionClosed` with the reason `Exited` when it returns the exit.
2. Before a run starts, the thread runtime compares the open sessions in the history with the sessions that `CommandSessions` holds. It appends `CommandSessionClosed` with the reason `Lost` for each open session that the process does not hold.
3. When a CLI run finishes, the CLI stops the thread's sessions and records the same closure before it exits.
4. The agent loop projects a `Lost` closure as a run note for the model. An `Exited` closure adds no note, because the tool result already reported the exit.

## Invariants

- When a run starts, the running process holds every session that the history shows as open.
- The model receives the note for a lost session before the input that follows it.
- Harness never closes a session in the history that its process still holds.

## Contract

| Event | Fields | Meaning |
| --- | --- | --- |
| `CommandSessionOpened` | `runId`, `sessionId` | A tool call in this run returned the session as running |
| `CommandSessionClosed` | `runId`, `sessionId`, `reason: 'Exited'` | A tool call in this run returned the exit |
| `CommandSessionClosed` | `runId`, `sessionId`, `reason: 'Lost'` | The process no longer held the session. `runId` names the run that opened it |

## Alternatives considered

- **Record closure only when the CLI exits.** A crash, a forced exit, a server restart, and pruning would leave the history wrong.
- **Read session IDs from saved tool results.** The text is a format for the model. Issue #21 rejected a text match on a provider message for the same reason.
- **Keep open sessions in a separate table.** [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) makes the history the only record of a thread.
- **Keep the process and attach to it after a restart.** This needs a supervisor that outlives the CLI, which is the server in [ADR-0003](0003-run-agents-through-one-local-server.md).

## Consequences

A run that yields a running command adds one event, and the collected exit adds another.
A history from an earlier version has no `CommandSessionOpened` events, so Harness never reports its sessions as lost.
If the CLI runs a thread whose sessions the server holds, the history reports them as lost. The server keeps their processes until it exits.
Pruning is reported at the next run start, not when it happens. After a crash, a process can still run even though Harness reports its session as lost.
An earlier Harness version cannot decode these events. Upgrade the CLI and the server together.

[ADR-0003](0003-run-agents-through-one-local-server.md) moved CLI runs to the server. Item 3 no longer applies, because the CLI holds no command sessions.

## References

- [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) and [ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md).
- [Command session closure](../../../packages/tools/src/command-session-closure.ts) and the [command tools](../../../packages/tools/src/command-tools.ts).
- [Restart test](../../../packages/thread-runtime/src/thread-command-sessions.test.ts).
- Tardigrade records the handle of deferred work in its event log and settles it when the thread reopens: [`packages/core/src/runtime/execution.ts` at `12818f8`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/packages/core/src/runtime/execution.ts).
