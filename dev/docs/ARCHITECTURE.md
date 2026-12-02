# Architecture

This document describes the components, their responsibilities, and their boundaries.
Accepted [ADRs](adr/README.md) record the decisions behind each boundary. Proposed ADRs describe the target that implementation follows.
The [glossary](../../GLOSSARY.md) defines the domain terms.

## Foundation

| ADR | Decision | Status |
| --- | --- | --- |
| [0001](adr/0001-build-on-effect-and-effect-ui.md) | Effect v4 is the application foundation, and Effect UI renders interfaces | Accepted |
| [0002](adr/0002-use-bun-and-shared-oxlint-presets.md) | Bun is the runtime and toolchain, and shared Oxlint presets define the lint policy | Accepted |
| [0003](adr/0003-run-agents-through-one-local-server.md) | One local server owns execution, and clients call one RPC surface | Proposed |
| [0009](adr/0009-own-the-agent-loop-and-call-providers-as-models.md) | Harness owns the agent loop, and providers only stream model responses | Proposed |
| [0010](adr/0010-give-agents-orchestration-as-native-tools.md) | Agents reach orchestration through native tools | Proposed |
| [0006](adr/0006-commit-orchestration-state-before-side-effects.md) | State and side-effect intent commit in one transaction before side effects run | Proposed |
| [0007](adr/0007-coordinate-agents-through-tasks-dispatches-and-mailboxes.md) | Tasks, dispatches, and mailboxes coordinate agents | Proposed |
| [0011](adr/0011-keep-one-history-and-cache-provider-sessions.md) | The thread history is the only record, and provider sessions are caches | Proposed |

ADR-0009, ADR-0010, and ADR-0011 supersede ADR-0004, ADR-0005, and ADR-0008.

## Target components

```text
browser (Effect UI) ──WebSocket──┐
                                 ├── server (Bun) ── agent loop ── providers ─┬─ claude -p (Claude subscription)
harness CLI ──────local socket───┘        │              │                    └─ ChatGPT backend (Codex)
                                          │              └── tools (files, commands, orchestration)
                                          ├── SQLite (events, read models, outbox, mailboxes)
                                          └── Git and worktrees
```

| Component | Responsibility |
| --- | --- |
| `packages/contracts` | The RPC group, payload schemas, and turn item schemas shared by the server and every client |
| Server | Owns agent loops, provider sessions, Git, worktrees, and the database. Serves the RPC group and the web app |
| Orchestration | Deciders, the transactional commit, the outbox worker, tasks, dispatches, and mailboxes |
| Agent loop | Builds each model request, runs tool calls with approvals, compacts the history, and applies the retry policy |
| Tools | File, command, and orchestration operations that the agent loop runs for a model |
| Providers | Turn a model request into a streamed response, and keep a pool of provider sessions |
| Web app | Renders projects, threads, the run timeline, and approval requests with Effect UI |
| CLI | Calls the RPC group for people and scripts |

Package names other than `contracts` are decided when each component lands.

## Flows

### A run

1. A client sends a command, such as a user message for a thread.
2. The decider produces events and a side-effect intent to start a run. One transaction commits both.
3. The outbox worker starts the agent loop for the thread.
4. The loop sends a model request built from the thread history. The provider reuses a provider session only when it holds a prefix of that history.
5. The loop runs the tool calls in the response, after any approval, and sends the results in the next model request.
6. The server commits each turn item and publishes it in sequence order.
7. The run ends when the model stops without tool calls. The server then delivers waiting mailbox messages to the thread.

### Delegation

1. A coordinator agent creates a task with an orchestration tool.
2. When the task is ready, the server creates a dispatch and starts a worker thread with the task and its dispatch ID.
3. The worker can send messages to the coordinator or to peers. The server delivers each one when its recipient is idle.
4. The worker reports its result with its dispatch ID. The server refuses a report from a superseded dispatch.
5. The result reaches the coordinator's mailbox and becomes the input of its next run.

## Rendering

The web app subscribes to a thread through an RPC stream. It receives a snapshot, then the events after the snapshot's sequence number.
After a reconnect, the server resumes from the client's last sequence when it still retains every later event.
Otherwise, it sends a fresh snapshot and streams the events after that snapshot's sequence number.
The server coalesces streaming text before it publishes, so a streaming message updates one timeline row at a time.
The timeline renders turn items with the Effect UI `Virtualizer`. An embedded terminal is a later decision and would use an Effect UI `Mount`.

## Workspace

| Path | Responsibility |
| --- | --- |
| `apps/*` | Deployable entry points. Apps compose packages and provide platform Layers |
| `packages/*` | Owners of domain logic, services, and Effect UI components shared by apps |
| `dev/` | Developer scripts and documentation |
| `scripts/` | The check gate and Git hook entrypoints |
| `repos/` | Read-only references pinned in `repos.json`, never imported |

Apps depend on packages. Packages never import apps or `repos/`.
Inside an Effect UI app, `domain` imports only packages and other `domain` files, and pages import features.
The [Effect UI practices](best_practices/effect-ui.md#project-structure) define the full direction.

## Reference implementations

- [T3 Code at `0353e27`](https://github.com/pingdotgg/t3code/tree/0353e276be35d8ab1a84d0d009db8c5bb7388cdd): the transactional outbox and the run timeline.
- [Orca at `594fe53`](https://github.com/stablyai/orca/tree/594fe53b6e3afc3cdab79367dbd6e4c0ef7834b1): tasks, dispatches, and mailboxes.
- [pi at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a): the agent loop, compaction, and the Codex provider.
- [`pi-claude-cli` at `b410260`](https://github.com/dmmulroy/pi-claude-cli/tree/b4102609d865b688cb2885e0c7dd73a3206f9b67): Claude as a model through the Claude Code CLI, on Effect 4.

Update this document when a change adds a component, moves a responsibility, or changes a flow.
