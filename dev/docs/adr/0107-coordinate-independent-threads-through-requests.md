# ADR-0107: Coordinate independent threads through requests

**Date:** 2026-12-23

**Status:** Accepted

## Context

A coordinator can [delegate a task](0031-delegate-tasks-to-worker-threads-through-thread-history.md) to a worker and [stop that worker](0102-stop-workers-and-resume-on-each-reply.md). The worker belongs to that coordinator. The user answers the coordinator, not the worker. Archiving the coordinator archives its workers.

Consider two conversations about an API and its client. The user wants the API agent to ask the client agent to check a changed contract, then continue working in either thread. Neither agent owns the other conversation. A worker would put the client under the wrong owner. [Recall](0093-scope-memory-to-the-project.md) can find evidence but cannot request work.

## Decision

Let a coordinator request work from another coordinator in the same project. Give the sender a receipt for that request, not control of the receiving thread.

### Ownership

| Concept | Owns | Does not grant |
| --- | --- | --- |
| Project | Eligible threads and the user's coordination policy | Shared history by default |
| Thread | One agent's conversation, settings, environment and workers | Control of threads it started |
| Thread request | One sender, one recipient, one input and at most one outcome | Access to the recipient's other runs |
| Worker task | Work under one coordinator, including questions and cancellation | Independent contact with other coordinators |
| Thread group | A user-editable collection of coordinators with a shared goal | Permission, execution order or shared lifecycle |

Starting a thread records its origin, not a worker relationship. Its catalog entry has no worker coordinator. The recipient has its own composer, can delegate workers and can outlive the sender. Stopping, archiving or deleting either coordinator never cascades to the other.

### Component boundaries

- `packages/contracts` defines request identity, input origin, receipts, outcomes and workspace views. A request is not a second kind of run.
- `packages/agent-loop` exposes direct and code mode tools, parks waits and consumes outcomes. It keeps request identity across compaction and distinguishes agent input from user input when building model requests.
- `packages/thread-runtime` resolves project membership and grants from the catalog. It does not start runs.
- `apps/server` composes those services, records intent, reserves checkouts, reconciles delivery and publishes workspace changes. Providers see the same model requests regardless of which client started the conversation.
- `apps/web` renders links between requests and outcomes, keeps the user in control of each composer and shows groups separately from the worker panel. Closing a tab or collapsing a group sends no execution command.

### Instructions, roles and skills

1. A new coordinator uses [normal thread creation](../../../apps/server/src/thread-creation.ts) in the selected checkout. It loads personal and project instructions, available agent definitions and skills there. It receives the request text, not the sender's prompt, history, provider session, attachments or task snapshot. An existing recipient keeps its own settings and context.
2. An [agent definition](0101-give-workers-a-role.md) still names a worker role. A recipient can call `delegate` with a named reviewer and keep the resulting worker for follow-up tasks. Starting a thread does not turn a definition into a persistent agent or let a read-only worker route a write through a coordinator.
3. A [skill](0048-list-model-invocable-skills-in-the-system-prompt.md) describes how to work. The recipient can select a listed skill and read it in its own environment. Request text is not accepted user input: it cannot create a skill or worker mention, invoke a user-only skill by mention, or grant recall through a thread reference. Do not forward resolved paths as mentions.
4. Project memory remains user-approved. A result is evidence in the sender's history, not a saved decision. Neither instructions, definitions, skills nor retrieved text grant access to another thread.

### Contract

The agent loop offers these direct tools to eligible coordinators. A cell cannot hold a durable wait. A request ID identifies the original call across retries. The receipt includes the recipient and input IDs, and a run ID only after acceptance.

| Tool | Effect |
| --- | --- |
| `start_thread` | Create an independent coordinator and submit its first request. Require a title, task and checkout choice: reuse the sender's checkout or create a project worktree from a named base. Honor validated model, thinking and speed overrides. Never switch an existing checkout. |
| `message_thread` | Submit text to an eligible existing coordinator. Start when idle or queue behind active work. Never interrupt a user or answer a pending question. |
| `wait_thread` | Wait for one of the caller's request IDs, not the recipient's latest run. Return an already recorded outcome immediately. |
| `cancel_thread_request` | Withdraw the caller's queued input or request cancellation of the run still working exclusively on that input. Report whether withdrawal succeeded, cancellation was requested or nothing changed. |

**2026-12-31:** `start_thread` no longer requires a title. The agent passes one only when the user asked for it. Otherwise the thread starts without a title and is eligible for an automatic one from its task, like a thread that the user starts. A build from before this change cannot place a pending start without a title and closes it as unavailable. Before a rollback to such a build, let pending starts finish.

Both submission tools return a receipt without waiting for completion. Multiple calls in one response start independent work. Optional `notify` defaults to false. With it, the sender can end its run and receive one attributed follow-up when the outcome is ready. Without it, the sender can still wait explicitly. A returned outcome never requests a reply of its own.

Code mode exposes `tools.threads` for eligible targets and `tools.thread_status` for current state and request progress. Neither returns conversation text, command output or pending questions. [`tools.recall`](../../../packages/tools/src/recall.ts) remains the only historical query. Progress changes update the workspace without waking a model.

Keep organization separate from delivery. `tools.group_threads` changes membership and `tools.organize_thread` renames, pins or archives only with separate management permission and the same checks as the client. A new thread joins the sender's group or starts one with it. Sending to an existing thread never moves it. Retrying a start must not undo a user's later move. Ungrouping must match the membership the caller confirmed. Workers stay in their coordinator's panel.

### Delivery and recovery

1. **Record intent.** The server commits the request with its originating thread, run and tool call IDs before the server acts. Derive a stable input ID from that identity. Reserve a new thread through [thread startup](../../../apps/server/src/thread-startup.ts) with that ID. A retry reuses the reservation and receipt. A reservation is not a running thread.
2. **Admit the input.** The server rechecks eligibility and submits a distinct agent-authored input under the recipient's normal write gate. It must not take the [user answer path](../../../packages/agent-loop/src/thread-input.ts). Preserve the sender and request IDs as structured fields in history, model context and the timeline. Never infer authority from a text prefix.
3. **Bind one run.** A recipient accepts one request as the start of a new run. Never combine it with another request or user input. A queued request waits behind user work, a pause or a question. A question in the requested run belongs to the user. Release a waiting sender with a nonterminal waiting status, not the question or permission to answer it.
4. **Collect the outcome.** The server reads the first stop of the bound run and records success, failure, pause or cancellation. Only a successful, uninterrupted request can return a final answer of up to 8,000 characters, subject to the result grant. If a person takes over or answers a question, close the request as taken over with no answer text. A later continuation or user run cannot replace it. Failed creation, withdrawal before acceptance and loss of access also close the request, even without a run.
5. **Deliver once.** An explicit wait takes precedence over an undelivered notification. Commit consumption with the wait result or acceptance of the notification, never both. A later wait can read the recorded outcome without causing another wake. Notifications wait behind user work and cannot answer questions. A cancelled wait does not cancel the recipient. Waits in the same model response form a batch. Pending thread waits do not block worker replies. Pending workers and other batches do not block a completed batch.
6. **Recover from history.** The server reconciles committed requests after restart and on progress, as it does for worker calls. The server writes request state to sender history and submits agent input through the receiving loop. Never hold both thread locks while waiting. Rebuildable indexes may locate outstanding requests but cannot own their state. A missing target closes the request as unavailable, never as a reason to recreate it.

### Authority and limits

- Coordination is off by default. The user enables new starts per project and authorizes contact with existing recipients explicitly. An authorized start includes a separately revocable contact from the sender to that new thread. Edits to other grants cannot reinstate it. Discovery reveals only eligible targets. Sending, returning answer text, managing metadata and [sharing history](../../../packages/thread-runtime/src/thread-references.ts) are separate grants. Without a result grant, return status only.
- Recheck the current project, membership, grants and archive state at submission, acceptance and result delivery. Revocation or archive blocks pending delivery without waking or restoring a thread. Deletion leaves no obligation to start a replacement. Already delivered text remains part of the receiving history.
- Cancellation compares the request, accepted input and run under the recipient's write gate. If a user took over or another run started, refuse. A requested stop is not a confirmed stop. Only the recipient controls its own workers.
- Only user-initiated coordinator runs can issue new requests. Runs started by requests or notifications may delegate workers but cannot start a request chain. Reject self-addressing and a wait that would close a cycle, including a request queued behind a waiting run. Limit outstanding requests to eight per sender and 32 per project before reserving work.
- These rules govern Harness tools, not access through the [operating system](0019-run-tools-without-approvals-or-a-sandbox.md). Sharing a checkout does not isolate edits. A new project worktree does not carry the uncommitted changes of an [isolated worker's snapshot](0103-isolate-a-worker-in-its-own-worktree.md).

### Compatibility and rollback

- A client announces that it understands requests with the `x-harness-thread-requests` header. Without it, the server sends requests and agent input as attributed assistant text and withholds their raw events. An already open older tab or CLI keeps working and never shows agent input as user text.
- The first recorded request is a one-way boundary for the thread database. An older server cannot decode the request events, so a sender history does not open. It opens a recipient history but ignores the input origin, so it treats agent input as user input and can run queued agent input with user authority. Do not run an older server against such a database. Disabling coordination does not reverse this.
- Rollback restores a backup from before the first request, as the [runbook](../runbooks/roll-back-before-thread-requests.md) describes. There is no down migration.

## Invariants

- Replaying a start after reservation or a send after acceptance creates neither a second thread nor a second input.
- A message from an agent cannot become a user answer, a permission grant or a user-authored recall result.
- A wait, cancellation or delayed notification for one request never selects a newer run by thread ID alone.
- Losing a race with a user's edit, takeover or group change does not undo that choice.
- Progress alone never starts a model request. A completed request causes at most one automatic delivery to the sender.

## Alternatives considered

- **Address any coordinator with `message_worker`.** Worker calls carry task ownership and route questions to the coordinator. Independent threads must keep the user in control.
- **Let the sender interrupt or stop a thread by ID.** The recipient may have moved on to unrelated user work before the command arrives.
- **Introduce a persistent agent, mailbox or workflow engine first.** None is needed to identify an input, recover its delivery or return its outcome. A future schedule could initiate work under a separate user grant without owning conversation history.

## Consequences

A user can ask the API thread to request a compatibility check from the client thread. The client can use its testing skill and delegate a read-only review. The API thread receives the agreed result, not the reviewer's history. The user can continue either conversation independently.

The server needs a distinct input origin, request recovery and policy checks. The UI must show the sender, destination, queued state and outcome separately. A coordinator cannot silently redirect a busy peer, broadcast work, recursively start threads or coordinate across projects. This decision does not change existing worker calls or enable scheduled execution.

### Mixed versions and rollback

A write whose guarantee the server does not understand must fail without changing anything. A new optional field on an existing RPC is not enough, because an older server can drop it and accept the rest. Such a write uses a new RPC name, which an older server rejects as unknown. The browser reports `ServerOutdated` and keeps the user's text. `CreateThreadInGroup` follows this rule. `GroupThreads` already rejects unknown fields, so an older server refuses a guarded edit too.

A build that stores groups without icons can open the same database:

- Group IDs, names and members stay readable. Icons stay on the rows that the older build does not rewrite.
- Adding a thread there saves the new member without the icon. The next upgrade restores it from the other members. Renaming a group there can remove the icon from every member, and an upgrade cannot recover it.
- A build that knows only the first six icons rejects any other name in `icon` and then cannot list threads. New icons and every color are therefore saved in `look`, which that build ignores. It shows such a group without an icon, or with the plain icon if it knows the name. A group change there can remove the look from every member, and an upgrade cannot recover it.
- If a rename there reaches only part of a group, the next upgrade prefers a name saved without an icon. If several remain, it uses the first in binary text order.
- An open page from the newer build cannot start a chat in a group. Its draft stays in browser storage. The older page does not list it, and it returns after the upgrade.
- A chat in a group that is still starting, or that failed to start, loses its group if the older build recovers or retries it. Before a downgrade, wait for these starts, or delete the failed ones, until this query returns zero:

  ```sh
  sqlite3 ~/.harness/threads.sqlite "SELECT COUNT(*) FROM thread_starts WHERE json_extract(request, '$.group') IS NOT NULL"
  ```

## References

- [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) and [ADR-0023](0023-park-runs-for-user-questions.md) define the history and parked-run boundaries.
- [Worker delegation](../../../packages/agent-loop/src/task-delegation.ts) and [background completions](../../../apps/server/src/background-completions.ts) show the existing input identities and the distinction between silent progress and a follow-up.
- Design references only: [attempt identity and progress](https://github.com/stablyai/orca/blob/19d4c9fdcdacacf80b4deb595f372ae19617e313/docs/site/content/docs/cli/orchestration.mdx), [group membership](https://github.com/pingdotgg/t3code/blob/adf6f4d11ae2c6dfd182823dd9a4199c2464df2f/apps/server/src/mcp/spawnGroup.ts) and [attribution of results](https://github.com/n8n-io/werk/blob/ce9c0067b2f5ae814cf628d56d3a3f6ea594fad7/packages/host/src/threads/report-back.ts). No external implementation or protocol is required.

## Notes

- 2026-12-24: [ADR-0108](0108-complete-and-snooze-threads-without-archiving-them.md) adds completion and reopening under the existing management grant. Neither group membership nor contact alone grants those actions. New input can still reach a completed or snoozed recipient under the ordinary delivery rules.
- 2026-12-25: [ADR-0113](0113-limit-thread-coordination-by-rules-instead-of-grants.md) replaces the grants in Authority and limits with one global switch, on by default. Requests, limits, delivery and recovery stay as described here. `EditThreadGroup` replaces the `GroupThreads` RPC.
- 2026-12-25: Two starts from `origin/next` returned receipts and then closed as `failed` without a reason, because a base had to be a local branch and only placement checked it.
  - The server now refuses a start at the call when local data shows that it cannot work: an unknown base, an invalid or taken branch name, or a model setting that the catalog does not accept. It records no request. Placement repeats the checks.
  - A base can be a remote-tracking branch. The server fetches it before placement and starts from the fetched commit, never from the cached one. The call itself does not contact the remote.
  - `ThreadRequestClosed` can hold a `reason` code. Events without it still decode, and an older server ignores it.
  - Design reference only: [T3 Code](https://github.com/pingdotgg/t3code/blob/64a13e6e37f9916e423aa721ce6ff74c83da126b/apps/server/src/orchestration-v2/ThreadLaunchService.ts) also checks the base and branch name before it accepts a launch. It creates the thread before the checkout, so a late failure appears in that thread. It replaces a missing base with the default branch and can show Git output. Harness does neither: the sender chose the base, and a request reports a fixed reason.
- 2026-12-25: `start_thread` accepts the ID of an existing group, so an agent no longer has to start a thread in the group of the sender and then move it. Without the ID, the new thread still joins the group of the sender or starts one with it.
- 2026-12-25: [ADR-0118](0118-close-a-request-when-its-work-ends.md) amends Collect the outcome. A request follows the runs that continue its bound run after a background wait, and cancellation can end that wait.
- 2026-12-27: [ADR-0129](0129-wake-the-sender-of-a-thread-request.md) removes `wait_thread` and its cycle check, and turns `notify` on by default. A question in the recipient no longer reaches the sender. An outcome of a recipient that is no longer accessible wakes the sender without an answer. A run that background work or an outcome woke can send requests if all that work belongs to runs that could. A run that a request started still cannot. When another thread cancels a request run through `cancel_thread_request`, `RunCancelled.source` names that thread.
- 2026-12-28: [ADR-0130](0130-send-one-way-notices-between-threads.md) adds one-way notices beside requests. A notice reaches a working recipient in its open run, starts no run and has no outcome. Requests keep the delivery rules of this ADR.
- 2026-12-28: `EditThreadGroup` accepts `look` and `expectedLook`, an icon with an optional color. An older server refuses the unknown fields. `icon` and `expectedIcon` still work for open pages of an older build. Such a page cannot see a look, so its icon edit is refused once the group has one.
