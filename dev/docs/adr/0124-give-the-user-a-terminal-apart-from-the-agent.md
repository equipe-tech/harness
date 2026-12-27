# ADR-0124: Give the user a terminal apart from the agent

**Date:** 2026-12-27

**Status:** Accepted

## Context

The right panel shows the log of a command that the agent started. The user cannot type there or open a shell in the checkout of a thread.

A command session belongs to a run. It records its opening in the thread history, reserves the checkout, runs with a plain environment and reports its exit to the agent. A shell of the user needs none of that, and its screen can show passwords and tokens.

## Decision

`UserTerminals` in the server owns the shells of the user, separate from `CommandSessions`.

1. A terminal belongs to a coordinator thread and starts the login shell of the user in the working directory of that thread. A thread holds up to eight.
2. Harness gives the agent no way to list, read or write a terminal. No tool, prompt or thread event names one. This separation is not a security boundary, as the consequences explain.
3. A terminal survives a page reload and a closed panel. It ends when the user closes it, when the thread is archived or deleted, when a repair closes the sessions of the thread, or when the server stops. Nothing is saved to disk.
4. The server keeps up to 256,000 characters of output for each terminal. A new viewer gets that replay, then only later output.
5. The browser draws with `@xterm/xterm` and its WebGL renderer. Without WebGL, the page copies the styles that the content policy blocks into a constructed stylesheet, so the policy stays as strict as before.

## Invariants

- Terminal output never enters the thread history, a log or a trace.
- Drawing a replay never answers a query of the program, because the shell would read the answer as typed text.
- Input reaches the shell in the order in which the user typed it, also after the panel closes. A failed write is reported and never repeated.
- Input typed for one shell never reaches the shell that replaced it after a restart.
- A close, archive or deletion returns only after the processes of the shell session ended or received a kill.
- The shell starts only after the browser reports its size.

## Alternatives considered

- **Extend `CommandSessions`.** It would mix two owners, two environments and two lifetimes in one service, and one missing check would send the terminal to the model.
- **Let the agent read the terminal.** The werk project does this. The screen can hold secrets that the user never meant to send to a model.
- **Keep shells after a server restart.** It needs a separate daemon that owns the processes.
- **`node-pty`.** Bun already provides the pseudoterminal, so a native module adds only build work.
- **Allow inline styles in the content policy.** It weakens the whole page for one renderer.

## Consequences

A user can run anything that the server account can run, which the agent tools already allow without a sandbox. Access to the workspace therefore includes access to a shell.

A terminal does not reserve the checkout. The user can switch a branch or remove a file while a run works there, as in any other terminal.

The agent runs commands with the account of the server and without a sandbox. A command that searches for it can read the access token of the server and call the same API as the browser, so it can reach a terminal, as it can reach any file of that account. Only a sandbox or a separate account for the agent would close that path.

When a shell ends, Harness ends every process of its session, including one started with `nohup`. A process that creates its own session, such as a daemon or `tmux`, keeps running.

Two windows that show the same terminal share one size, and the last report wins.

Terminals need macOS or Linux. Harness finds the processes of a session through `/proc` on Linux and through `ps` and `getsid` on macOS.

## References

- [ADR-0030](0030-record-command-session-closure-in-thread-history.md) for command sessions.
- [User terminals](../../../apps/server/src/user-terminals.ts) and its [tests](../../../apps/server/src/user-terminals.test.ts).
- [werk](https://github.com/n8n-io/werk/tree/f7207bcd8f8a203313e85d697751930e318c0640), the design reference. No code was copied.
