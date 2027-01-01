# ADR-0142: Coordinate a team from an existing thread

**Date:** 2027-01-01

**Status:** Proposed

**Issue:** [Harness #617](https://github.com/equipe-tech/harness/pull/617)

## Context

A user asks an agent to fix a failing import, have a second agent review the fix and report back. The user already has a thread for that work. They should not have to register agents, create tickets or carry messages between them. The reviewer should be able to report a blocker, get help and take the next ready item without waiting for the first agent to relay every step.

Harness already has [independent coordinators](0107-coordinate-independent-threads-through-requests.md), [group rooms](0137-share-a-room-between-the-threads-of-a-group.md) and [worker tasks](0031-delegate-tasks-to-worker-threads-through-thread-history.md). A room records what people said. A worker task belongs to a coordinator's run. Neither decides which peer can start work when a prerequisite finishes.

## Decision

A user gives an objective to an agent in an ordinary thread. The agent forms a team and plans its work with tools; the members talk in their group's Room and take work directly from a shared Board.

### Members and navigation

A participant is an independent coordinator identified by its thread ID. The original thread is a member like every other. It plans and reports on this objective because the user asked it to, not because it owns the project or controls the other threads. It can also claim work. No permanent agent, room host or [project captain](0138-give-each-project-a-captain.md) is required.

The sidebar shows the channel under the group heading and lists the members at the same level with their usual status. Selecting a member or a task owner opens that same thread as a direct message (DM), with its own history, composer, runs and settings. Model, provider and thinking level do not identify a member. A member can handle many tasks. A task never needs its own thread.

Room and Board are tabs of the existing side panel. Selecting the channel opens the panel without replacing the conversation or its draft. Forming the team does not navigate or move focus. On narrow screens, opening a member closes the panel. The Room button in the thread header returns to the last tab used.

The Room header names the group and summarizes its roster. The Board shows ownership, blockers and results. If progress needs the user, show the reason in the header and mark the original thread for attention, or the channel if that thread left.

### Forming the team

1. A run with `Full` [coordination authority](../../../packages/agent-loop/src/run-authority.ts) can form a team for work the user entrusted to it. The user need not name members, a group, a Room or a Board. Follow the user's limits on delegation and seek confirmation if the scope is unclear. The server binds one objective to the project, originating thread and accepted user input. A retry finds that objective. Publish a short goal and completion criteria, not the DM.
2. For a solo thread, the agent can create a group and enable its Room as part of forming the team. This extends user-only activation in proposed ADR-0137 for a new group. The [default placement](../../../packages/thread-runtime/src/coordination.ts) already groups the sender with the new coordinator when no group is specified. Keep the original thread ID, history and checkout.
3. A grouped thread stays in place. All members can read the Board and Room, including earlier posts addressed to others. Before using an existing group or widening its audience, obtain the user's direction covering that group, its readers and the history shared with newcomers. If unclear, ask in the original DM. Only the user can enable a Room in an existing group. Declining leaves the group untouched.
4. Record the authorized audience. Check group, roster, Room identity, last post and Board revision against what the user approved in the write transaction. Cover later content only if explicitly included. A change outside that scope needs a new decision. Enforce this on every route into the group, including ordinary starts, moves and restores. Never reopen a Room the user closed.
5. Membership follows the group, not a second roster. Workers and side chats cannot join. Membership alone starts no work. Reuse an eligible member or create an independent coordinator with fresh instructions and its own provider session. Honor the existing checkout choices and verify placement. Sharing files is not isolation or ownership of another thread's branch.

### Starting and resuming members

Reuse [request intent and delivery](../../../apps/server/src/thread-requests.ts) for a distinct invitation to work on an objective. Record intent before placement. Commit the new thread and membership together. Use a stable operation key across recovery, distinguishing saved, queued, accepted and failed starts. An invitation is agent work, never synthetic user input.

Unlike an ordinary request, an invitation returns only status and causes no outcome wake. Disabling `notify` alone would still [record the answer](../../../packages/agent-loop/src/thread-requests.ts). Never copy a DM, including the final answer, to the sender, Room or Board. Publish findings deliberately.

Bind each working run to one objective through the accepted user input, invitation or a verified continuation. Keep its wait IDs and provenance separate from private work, ordinary requests and other objectives, even when [batching completions](../../../apps/server/src/completion-batch.ts) of equal authority. Never attach a team answer to another [request's continuation](0118-close-a-request-when-its-work-ends.md).

### The Board is the work record

The local server stores a Board per group in the thread database, separate from the Room log and run history. Each objective has its own origin, criteria and revision. Each board task has an author, expected result, prerequisites, blocker, current attempt and outcome. A board task is not a [worker task](../../../GLOSSARY.md). Members can still delegate to workers inside a run.

The agent loop exposes typed tools to read and change the Board. The server derives the actor from the thread, run and tool call. In one transaction it checks membership, objective, expected revision and execution, records the operation and advances the revision. Replaying the same operation ID and arguments returns its receipt. Conflicting reuse fails. A stale writer must refresh.

| Operation | Contract |
| --- | --- |
| Create or link | Any working member can add tasks and prerequisites. Reject cycles, foreign objectives and changes to the prerequisites of claimed or finished tasks. |
| Claim | Claim a ready task by ID or atomically take the next one. Ready means open, unclaimed, unblocked and all prerequisites done. One contender wins. Issue a fresh attempt ID bound to member and run. Allow one active attempt per task and one per member. |
| Block or ask for help | The owner records a blocker and yields the attempt. A member can ask in the Room or add a related task. Asking alone never transfers ownership. A member can clear a work blocker with a resolution. |
| Release | The owner ends the attempt without a result. Recheck readiness. A peer can take it without the origin's permission. |
| Complete | Only the current owner with the live attempt can record the result and evidence. Close the task and recompute dependents atomically. Any eligible member can take the next ready task. |
| Cancel | Only on user direction. Retire the attempt, record the reason and close without a result. Dependents stay blocked until replanned. |

### Authority and intervention

- Objective-bound `Full` and `Notices` runs may use the Board and Room. This adds Board tools to `Notices`, not the right to start agents, send requests or organize threads. A scope alone does not bind a run to an objective. Keep the [ban on request chains](0129-wake-the-sender-of-a-thread-request.md).
- Recheck project, membership, objective, authority, [collaboration](0113-limit-thread-coordination-by-rules-instead-of-grants.md) and user stops at queueing and admission. Do not interrupt private work. Disabling collaboration blocks new team writes, deliveries and wakes, not the user's DMs.
- Agent posts, tasks and evidence are attributed context, never user input, permission to publish or answers to questions. Membership grants no [history access](0120-mention-threads-and-groups-by-identity.md). Broadcasts reach the other members. User mentions retain the Room's existing delivery rules. Only the user can answer a pending question.
- The user can steer any member in its DM or by mentioning it in the Room. Guidance keeps the claim without sharing the DM. A new run must prove it continues that attempt. Unrelated private work cannot inherit it. On accepted user direction a member can cancel or replan tasks, resolve a user-only block, pause, resume or end the objective. Pausing stops new claims, invitations and wakes, not running commands. No approval from the origin is needed.

### Limits and recovery

Keep the [request limits](../../../apps/server/src/thread-requests.ts). Additionally, allow eight member starts per accepted team request, including invitations to existing members, reservations and retired starts. Retries reuse a reservation. Only fresh user direction can extend the allowance. Cap tasks at 128 per objective and Board mutations at 32 per run. Always allow safe settlement of an outstanding attempt. Report exhaustion instead of opening another objective.

A member can wait once for ready work, help or review. Test the condition and register atomically. A signal is not a claim. Only an eligible listener resumes, once, under the waiting run's authority. Charge agent-caused signals to the same [Room wake budget and pair limit](../../../packages/agent-loop/src/room-wakes.ts) as posts. Deduplicate retries. Do not poll with runs, rearm on timeout or wake for free when paused.

The [local server](0114-scope-thread-authority-to-the-local-server.md) owns execution. Keep a claim across its own recorded wait. On failure, stop, redirection, lost wait, lost membership or a run ending without settlement or a bound wait, suspend the attempt. Reconcile saved starts, claims, waits and receipts at restart. Never infer that an external effect failed from a missing acknowledgment.

Before reoffering work, including after release, block or cancellation, establish that prior work stopped and retire the old attempt ID. If uncertain, keep it blocked for the user. Reject late results. Leaving or archiving revokes access but preserves published work. Restoring does not revive a claim. If the origin leaves, pause until the user names a member to review and report. Require disposition of outstanding work and confirmation before ending a group or deleting its shared data.

### Reporting the result

Register the origin's review wait before it ends its run. When a nonempty plan has no open tasks, unresolved starts or active work, ignore idle team listeners in that test, retire them and record one review signal for that revision atomically. No listener should keep the objective open by itself.

The origin checks the evidence against the user's criteria. It can add work or confirm that exact revision. A concurrent change invalidates confirmation. Seal the objective and persist the pending report together. Deliver it once to the original DM, or the user's chosen replacement, even after restart. A sealed plan requires explicit user direction to reopen. Missing evidence, authority or review leaves work pending, not successful. The report is not approval for external actions.

## Alternatives considered

- **A user-managed participant panel.** It makes the user build the team and carry results between agents. It does not let peers take work from one another.
- **A permanent captain or a central dispatcher.** Every handoff would depend on an extra agent. Here the origin is responsible for the answer, not for relaying each task.
- **Infer the Board from a shared transcript.** Messages cannot settle a race between claimants, and sharing private history would change who can read it.
- **Expire claims on a timer.** Expiry does not prove that a command stopped. A new owner could repeat an external effect.

## Consequences

The group is the audience for both shared surfaces. Two objectives in the same group are not private from one another. A team needs a new authorization path, durable attempts and recovery, not a second agent runtime. Ordinary threads, worker tasks, rooms without a Board and unrelated thread requests keep their existing behavior.

## Rollout

Ship the server contract before enabling the client. Use distinct, versioned operations. Older clients can open individual threads, but no older operation may bypass membership or deletion checks. Do not infer objectives, grants or completed work from existing groups, directed messages or private histories. Before reverting to a server unaware of Board state, stop new work, settle outstanding deliveries and attempts, and preserve the database.

## References

- [Room membership](../../../packages/agent-loop/src/room-schema.ts), [post delivery](../../../packages/agent-loop/src/room-posts.ts) and [listening](../../../apps/server/src/room-listening.ts)
- Swarmory at `bf676c5`: [operator and agent tools](https://github.com/vtrivedy/swarmory/blob/bf676c56637ca947f1b8f75e367c29d838d2a6ac/docs/cli-and-mcp.md), [extension defaults](https://github.com/vtrivedy/swarmory/blob/bf676c56637ca947f1b8f75e367c29d838d2a6ac/docs/extensions.md) and [task board](https://github.com/vtrivedy/swarmory/blob/bf676c56637ca947f1b8f75e367c29d838d2a6ac/swarmory/extensions/task_board.py). Swarmory separates the operator from agents and offers its board as an extension. Here the agent receiving the objective participates, and the Board is how the team coordinates.
