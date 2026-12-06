# ADR-0003: Run agents through one local server

**Date:** 2026-12-02

**Status:** Proposed

## Context

Harness runs agents that call models from providers, such as Claude and Codex, and shows their work to users.
Provider processes, Git, and durable state must have one owner, or two clients can start the same work or read stale state.
T3 Code and Orca both give one runtime the ownership of execution and let every client call it through one RPC surface.
The first client is a browser. A desktop app and a terminal client can follow.

## Decision

One Bun server per machine owns execution, and every client controls it through one typed RPC surface.

1. The server owns the agent loops, provider processes, Git, worktrees, and the database. A client never runs agent work or reads project files itself.
2. A `contracts` package declares the RPC surface as one `RpcGroup` from `effect/rpc`, with `Schema` for every payload.
3. The server serves that group over a WebSocket for the browser and over a local socket for the CLI.
4. The server also serves the Effect UI web app. The v1 user opens it in a browser on the same machine.
5. A transport handler decodes the request, calls one service method, and maps the typed failure. Domain logic lives in services, so the browser, the CLI, and future clients reach the same behavior.
6. A client connection authenticates with a token that the server writes to a file only the user can read.

## Alternatives considered

- **Desktop app from the start, with Electron or Electrobun.** It adds packaging, signing, and a second process model before the core works. The browser client reaches the same server.
- **Terminal client first, with the Effect UI `opentui` host.** It limits diff and timeline rendering, and the guides target the HTML host first.
- **A separate RPC surface for the CLI.** Orca shows that one surface for every client keeps behavior aligned.

## Consequences

Remote access, mobile clients, and a desktop shell can connect later without moving execution.
The server is a single point of failure on the machine. A crash stops every agent until restart. [ADR-0012](0012-run-the-agent-loop-item-by-item.md) makes each run recoverable, and [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md) makes delegated tasks recoverable.
The browser client requires the server to stay running. A service manager or a desktop shell is a later decision.

## References

- [ADR-0001](0001-build-on-effect-and-effect-ui.md).
- T3 Code architecture: [`docs/internals/01_architecture.md` at `0353e27`](https://github.com/pingdotgg/t3code/blob/0353e276be35d8ab1a84d0d009db8c5bb7388cdd/docs/internals/01_architecture.md).
- Orca runtime RPC: [`src/main/runtime/rpc` at `594fe53`](https://github.com/stablyai/orca/tree/594fe53b6e3afc3cdab79367dbd6e4c0ef7834b1/src/main/runtime/rpc).
