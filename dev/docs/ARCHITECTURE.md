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
| [0004](adr/0004-drive-providers-through-structured-adapters.md) | Structured adapters drive providers, starting with Claude Code | Proposed |
| [0005](adr/0005-expose-orchestration-through-a-cli-and-skill.md) | Agents reach orchestration through a CLI and a skill | Proposed |
| [0006](adr/0006-commit-orchestration-state-before-side-effects.md) | State and side-effect intent commit in one transaction before side effects run | Proposed |
| [0007](adr/0007-coordinate-agents-through-tasks-dispatches-and-mailboxes.md) | Tasks, dispatches, and mailboxes coordinate agents | Proposed |
| [0008](adr/0008-separate-threads-from-provider-threads.md) | Threads stay separate from provider threads, and handoffs send only unseen runs | Proposed |

## Target components

```text
browser (Effect UI) ──WebSocket──┐
                                 ├── server (Bun) ── provider adapters ── Claude Code
harness CLI ──────local socket───┘        │
                                          ├── SQLite (events, read models, outbox, mailboxes)
                                          └── Git and worktrees
```

| Component | Responsibility |
| --- | --- |
| `packages/contracts` | The RPC group, payload schemas, and turn item schemas shared by the server and every client |
| Server | Owns provider sessions, Git, worktrees, and the database. Serves the RPC group and the web app |
| Orchestration | Deciders, the transactional commit, the outbox worker, tasks, dispatches, and mailboxes |
| Provider adapters | Translate one native protocol into turn items, capabilities, and run outcomes |
| Web app | Renders projects, threads, the run timeline, and approval requests with Effect UI |
| CLI | Calls the RPC group for agents, people, and scripts, and bundles the orchestration guide |

Package names other than `contracts` are decided when each component lands.

## Flows

### A run

1. A client sends a command, such as a user message for a thread.
2. The decider produces events and a side-effect intent to start a run. One transaction commits both.
3. The outbox worker starts the run through the provider adapter, after the handoff of any runs that the provider thread has not seen.
4. The adapter streams turn items. The server commits them and publishes them in sequence order.
5. The run ends with one terminal update, and the server delivers waiting mailbox messages to the thread.

### Delegation

1. A coordinator agent creates a task through the CLI.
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

- [T3 Code at `0353e27`](https://github.com/pingdotgg/t3code/tree/0353e276be35d8ab1a84d0d009db8c5bb7388cdd): structured providers, transactional outbox, and thread handoff.
- [Orca at `594fe53`](https://github.com/stablyai/orca/tree/594fe53b6e3afc3cdab79367dbd6e4c0ef7834b1): CLI and skill injection, tasks, dispatches, and mailboxes.

Update this document when a change adds a component, moves a responsibility, or changes a flow.
