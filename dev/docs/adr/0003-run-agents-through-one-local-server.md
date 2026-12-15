# ADR-0003: Run agents through one local server

**Date:** 2026-12-02

**Status:** Accepted. [ADR-0066](0066-run-the-local-server-as-an-optional-user-service.md) amends item 9 for explicit service commands.

## Context

Harness runs agents that call models from providers, such as Claude and Codex, and shows their work to users.
Provider processes, Git, and durable state must have one owner, or two clients can start the same work or read stale state.
T3 Code and Orca both give one runtime the ownership of execution and let every client call it through one RPC surface.
The first clients are a browser and the `harness` CLI. A desktop app can follow.

## Decision

One Bun server owns each configured database and its execution. Every client of that database controls the server through one typed RPC surface.

1. The server owns the agent loops, provider processes, Git, worktrees, and the database. A client never runs agent work or reads project files itself.
2. A `contracts` package declares the RPC surface as one `RpcGroup` from `effect/rpc`, with `Schema` for every payload.
3. The server serves that group on two listeners with the same handlers. The browser uses a loopback listener. The CLI uses a Unix socket in a directory that only the user can enter. Requests use HTTP, and streams use a WebSocket.
4. The server also serves the Effect UI web app, which it bundles on the first request. The v1 user opens it in a browser on the same machine.
5. A transport handler decodes the request, calls one service method, and maps the typed failure. Domain logic lives in services, so the browser, the CLI, and future clients reach the same behavior.
6. A client connection authenticates with a token that the server writes to a file only the user can read.
7. The server holds an exclusive SQLite lock next to the database while it runs. A second server for the same database refuses to start.
8. The server publishes its process ID, URL, and socket path in a state file next to the database. The CLI reads that file and the token file to connect. The CLI refuses a file that another user owns or can change, a URL outside `127.0.0.1`, and a socket directory that another user can enter.
9. The user starts the server with `harness server`. The CLI never starts a server and never runs agent work when no server is running.
10. A client follows a thread through one stream of committed events and text deltas after a sequence. The stream ends when no execution owns the thread and its run waits for no delegated task.

## Invariants

- At most one server process owns a database. Servers of different databases can run on the same machine.
- The CLI sends requests only through the socket that a state file of the user names. Only a process of the user can listen on that socket.
- A follower receives each committed event once, in sequence order.
- A follower receives the text deltas of a response before the event that commits that text.
- A follower that joins during a response first receives the streamed text that no event commits yet.

## Alternatives considered

- **Desktop app from the start, with Electron or Electrobun.** It adds packaging, signing, and a second process model before the core works. The browser client reaches the same server.
- **Terminal client first, with the Effect UI `opentui` host.** It limits diff and timeline rendering, and the guides target the HTML host first.
- **A separate RPC surface for the CLI.** Orca shows that one surface for every client keeps behavior aligned.
- **The loopback listener for the CLI.** T3 Code protects loopback with a token file that only the user can read. Loopback does not bind a connection to the server. Another local process can take the port after the server stops and receive a prompt or an attachment. A check of the process ID before each request narrows that window but does not close it. A socket in a private directory lets the operating system decide who can listen, as in Orca.
- **A proof of the token on one WebSocket for every CLI request.** It keeps one listener. It adds a handshake, moves attachment uploads to WebSocket frames, and raises the frame limit for the browser too.
- **Execution in the CLI when no server runs.** It keeps two execution paths, and the CLI path has no delegation and no shared command sessions.
- **A server that the CLI starts in the background.** The server keeps the environment of the shell that started it, and a hidden process holds provider sessions. T3 Code, Orca, and Tardigrade all require an explicit start.
- **A full thread snapshot on each change for the CLI.** `WatchThread` serves the browser that way. It carries no text deltas, and its cost grows with the history.

## Consequences

Remote access, mobile clients, and a desktop shell can connect later without moving execution.
The server is a single point of failure on the machine. A crash stops every agent until restart. [ADR-0012](0012-run-the-agent-loop-item-by-item.md) makes each run recoverable, and [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md) makes delegated tasks recoverable.
Every client requires the server to stay running. A service manager or a desktop shell is a later decision.
A run continues after the CLI exits, and a second client can follow or cancel it.
Tools run with the working directory of the thread and the environment of the server, not the environment of the shell that runs the CLI.
The server creates the socket in a new directory under the temporary directory, because a socket path has a limit of about 100 bytes and a database path can exceed it.
The browser still depends on the token for the loopback listener, because a browser cannot open a Unix socket.
The CLI limits a prompt to the input length of the RPC surface.
The first Ctrl-C cancels the run that the input of the CLI joins. A prompt for a thread with an open run joins that run, so the cancellation ends that run and its delegated tasks.
The CLI takes no thread lock or patch lock, publishes no run activity, and holds no command sessions.
[ADR-0030](0030-record-command-session-closure-in-thread-history.md) item 3 no longer applies, because the server holds the command sessions of every run.

## References

- [ADR-0001](0001-build-on-effect-and-effect-ui.md).
- T3 Code architecture: [`docs/internals/01_architecture.md` at `0353e27`](https://github.com/pingdotgg/t3code/blob/0353e276be35d8ab1a84d0d009db8c5bb7388cdd/docs/internals/01_architecture.md).
- Orca runtime RPC: [`src/main/runtime/rpc` at `594fe53`](https://github.com/stablyai/orca/tree/594fe53b6e3afc3cdab79367dbd6e4c0ef7834b1/src/main/runtime/rpc).
- [Tardigrade at `12818f8`](https://github.com/clavia-labs/tardigrade/tree/12818f854456f8d00d406990b37f30985796261e): a CLI that reads events after a sequence from a host.
- Server ownership and state files: [`apps/server/src/local-server.ts`](../../../apps/server/src/local-server.ts) and [`packages/contracts/src/server-state.ts`](../../../packages/contracts/src/server-state.ts).
- Thread output order: [`apps/server/src/thread-outputs.ts`](../../../apps/server/src/thread-outputs.ts).
