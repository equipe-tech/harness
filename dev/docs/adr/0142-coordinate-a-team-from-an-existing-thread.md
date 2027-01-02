# ADR-0142: Coordinate a team from an existing thread

**Date:** 2027-01-01

**Status:** Proposed

**Issue:** [Harness #617](https://github.com/equipe-tech/harness/pull/617)

## Context

A user asks an agent to fix a failing import, have a second agent review the fix and report back. The user already has a thread for that work. They should not have to register agents, create tickets or carry messages between them. The second agent should be able to report a blocker, get help and take the next ready item without waiting for the first agent to relay every step.

Harness already has [independent coordinators](0107-coordinate-independent-threads-through-requests.md), [group rooms](0137-share-a-room-between-the-threads-of-a-group.md) and [worker tasks](0031-delegate-tasks-to-worker-threads-through-thread-history.md). A room records what people said. A worker task belongs to a coordinator's run. Neither decides which peer can start work when a prerequisite finishes.

## Decision

A user gives an objective to an agent in an ordinary thread. The agent forms a team and plans its work with tools; the members talk in their group's Room and take work directly from a shared Board.

### Members and navigation

A participant is an independent coordinator identified by its thread ID. The original thread plans the work and can claim tasks like any other member. It neither owns the project nor controls its peers. No permanent agent, room host or [project captain](0138-give-each-project-a-captain.md) is required.

The sidebar shows the channel under the group heading and lists the members at the same level with their usual status. Selecting a member or a task owner opens that same thread as a direct message (DM), with its own history, composer, runs and settings. Model, provider and thinking level do not identify a member. A member can handle many tasks. A task never needs its own thread.

Room and Board are tabs of the existing side panel. Selecting the channel opens the panel without replacing the conversation or its draft. Forming the team does not navigate or move focus. On narrow screens, opening a member closes the panel. The Room button in the thread header returns to the last tab used.

The Room header names the group and summarizes its roster. The Board shows ownership, blockers and results. If progress needs the user, show the reason in the header and mark the original thread for attention, or the channel if that thread left.

### Forming the team

1. A run with `Full` [coordination authority](../../../packages/agent-loop/src/run-authority.ts) can form a team for work the user entrusted to it. The user need not name members, a group, a Room or a Board. Follow the user's limits on delegation and seek confirmation if the scope is unclear. The server binds one objective to the project, originating thread and accepted user input. A retry finds that objective. Publish a short goal and completion criteria, not the DM.
2. For a solo thread, the agent can create a group and enable its Room as part of forming the team. This extends user-only activation in proposed ADR-0137 for a new group. The [default placement](../../../packages/thread-runtime/src/coordination.ts) already groups the sender with the new coordinator when no group is specified. Keep the original thread ID, history and checkout.
3. A grouped thread stays in place. All members can read the Board and Room, including earlier posts addressed to others. Before using an existing group or widening its audience, obtain the user's direction covering that group, its readers and the history shared with newcomers. If unclear, ask in the original DM. Only the user can enable a Room in an existing group. Declining leaves the group untouched.
4. Record the authorized audience. In the transaction that forms a team or admits a reader, check the group, roster, Room identity, last post and Board revision against what the user approved. Cover later content only if explicitly included. Reject changes outside that scope, including on moves, restores and retries. Never reopen a Room the user closed.
5. Membership follows the group, not a second roster. Workers and side chats cannot join. Membership alone starts no work. Reuse an eligible member or create an independent coordinator with fresh instructions and its own provider session. Honor the existing checkout choices and verify placement. Sharing files is not isolation or ownership of another thread's branch.

### Starting and resuming members

The audience check also applies when an ordinary `start_thread` names or inherits a protected group. If approval is missing or stale, reject [placement](../../../packages/thread-runtime/src/thread-placement.ts). Create no thread or membership, deliver no input and never substitute another group. Close an already recorded [request](../../../apps/server/src/request-delivery.ts) as `unavailable`.

Reuse [request intent and delivery](../../../apps/server/src/thread-requests.ts) for a distinct invitation to work on an objective. Record intent before placement. Commit the new thread and membership together. Use a stable operation key across recovery, distinguishing saved, queued, accepted and failed starts. An invitation is agent work, never synthetic user input.

Unlike an ordinary request, an invitation returns only status and causes no outcome wake. Disabling `notify` alone would still [record the answer](../../../packages/agent-loop/src/thread-requests.ts). Never copy a DM, including the final answer, to the sender, Room or Board. Publish findings deliberately.

Bind each working run to one objective through the accepted user input, invitation or a verified continuation. Keep its wait IDs and provenance separate from private work, ordinary requests and other objectives, even when [batching completions](../../../apps/server/src/completion-batch.ts) of equal authority. Never attach a team answer to another [request's continuation](0118-close-a-request-when-its-work-ends.md).

### The Board is the work record

The local server stores a Board per group in the thread database, separate from the Room log and run history. Each objective has an immutable origin, a current reviewer, completion criteria and a revision. Each board task has an author, expected result, prerequisites, blocker, current attempt and outcome. A board task is not a [worker task](../../../GLOSSARY.md). Members can still delegate to workers inside a run.

The agent loop exposes typed tools to read and change the Board. The server derives the actor from the thread, run and tool call. In one transaction it checks membership, objective, expected revision and execution, records the mutation and advances the Board revision. Only changes to an objective's work advance its own revision, not waits or deliveries. Replaying the same operation ID and arguments returns its receipt only under current access. Conflicting reuse fails. A stale writer must refresh.

| Operation | Contract |
| --- | --- |
| Create or link | Any working member can add tasks and prerequisites. Reject cycles, foreign objectives and changes to the prerequisites of claimed or finished tasks. |
| Claim | Claim a ready task by ID or atomically take the next one. Ready means open, unclaimed, unblocked and all prerequisites done. One contender wins. Issue a fresh attempt ID bound to member and run. Allow one active attempt per task and one per member. |
| Block or ask for help | The owner records a blocker and yields the attempt. A member can ask in the Room or add a related task. Asking alone never transfers ownership. A member can clear a work blocker with a resolution. |
| Release | The owner ends the attempt without a result. Recheck readiness after settlement. A peer can take it without the origin's permission. |
| Complete | Only the owner of the live attempt can complete it. In one transaction verify settlement, record the result and evidence, retire the attempt, mark the task done and recompute dependent readiness. |
| Cancel | Only on user direction. Retire the attempt, record the reason and close without a result. Dependents stay blocked until replanned. |

Before completion or reassignment, prevent new work on the attempt and verify that all commands, workers and external effects that could change the result have settled. A [stop request](../../../packages/tools/src/background-commands.ts) is not proof. If uncertain, keep the task and its dependents blocked for the user. Retire the old attempt ID before reoffering work, even after release, block or cancellation. Reject late results.

### Authority and intervention

- Objective-bound `Full` and `Notices` runs may use the Board and Room. This adds Board tools to `Notices`, not the right to start agents, send requests or organize threads. A scope alone does not bind a run to an objective. Keep the [ban on request chains](0129-wake-the-sender-of-a-thread-request.md).
- Check project, membership, audience and [collaboration](0113-limit-thread-coordination-by-rules-instead-of-grants.md) on every agent read and write of shared data. Recheck those limits, the objective, authority and user stops at queueing and admission. Disabling collaboration blocks agent access to shared data, team deliveries and wakes, not the user's DMs.
- Agent posts, tasks and evidence are attributed context, never user input, permission to publish or answers to questions. Membership grants no [history access](0120-mention-threads-and-groups-by-identity.md). Broadcasts reach the other members. Only the user can answer a pending question.
- The user can steer a member in its DM or by mentioning it in the Room. An ordinary [Room mention](../../../packages/agent-loop/src/room-deliveries.ts) addresses a thread and does not authorize intervention in an objective. For a team directive, save the user-selected objective, recipient and, where applicable, task and attempt IDs with the input. For a directive in the Room, bind each delivery to that target in the post transaction.
- Check the target against the run before admitting the directive and again in the transaction that changes the work. Retries and resends keep the binding. Reject a missing or stale target rather than steering another run or falling back to ordinary input. A new target requires fresh user direction.
- Guidance keeps the claim without sharing the DM. A new run must prove it continues that attempt. Never interrupt unrelated private work. On accepted user direction a member can cancel or replan tasks, resolve a user-only block, pause, resume or end the objective. Pausing stops new claims, invitations and wakes, not running commands. No approval from the origin is needed.

### Limits and recovery

Keep the [request limits](../../../apps/server/src/thread-requests.ts). Additionally, allow eight member starts per accepted team request, including invitations to existing members, reservations and retired starts. Retries reuse a reservation. Only fresh user direction can extend the allowance. Cap tasks at 128 per objective and Board mutations at 32 per run. Always allow safe settlement of an outstanding attempt. Report exhaustion instead of opening another objective.

A member can register a one-shot wait for ready work or help. The current reviewer can also wait for review. Test the condition and register atomically. A signal is not a claim. Consume the wait only when an eligible listener accepts its follow-up under the waiting run's authority. Do not poll with runs or rearm on timeout.

A Board signal creates no Room post or unread row. To admit an agent-caused signal, apply the [`room_pair_check`](../../../packages/agent-loop/src/room-schema.ts#L103-L115) rule to the member whose action met the condition and the listener. In the same transaction charge the wake once against the shared pair history and [Room wake budget](../../../packages/agent-loop/src/room-wakes.ts). A signal blocked by the pair limit stays blocked. A paused budget permits no agent-caused wakes.

The [local server](0114-scope-thread-authority-to-the-local-server.md) owns execution. Keep a claim across its own recorded wait. On failure, stop, redirection, lost wait, lost membership or a run ending without settlement or a bound wait, suspend the attempt. Reconcile saved starts, claims, waits and receipts at restart. Never infer that an external effect failed from a missing acknowledgment.

When a member leaves, is archived or is deleted, revoke access, suspend its attempts and invalidate its waits and queued team deliveries in the same transaction. This preserves published work and does not erase [posts already read](../../../packages/agent-loop/src/room-reading.ts) from surviving histories. Rejoining restores no claim, wait or role. Require disposition of outstanding work and confirmation before ending a group or deleting its shared data.

### Reporting the result

The origin is the first reviewer. If the reviewer loses membership, revoke its role and pause the objective until a user-designated replacement accepts. For a sealed objective, hold any pending report instead. When an eligible replacement accepts the user's direction in its own thread, atomically transfer pending review and reporting, invalidate the old assignment's wait and deliveries, and recheck readiness. Never transfer DM history or run authority.

A nonempty plan is ready for review when no open task, unresolved start or active work other than review remains. Ignore idle Board waits without retiring them. On each change or wait registration, test readiness and record one review signal per ready revision and reviewer assignment in the same transaction. If the reviewer cannot review now, it must register its own wait before ending the run.

Recheck the signal's revision and assignment at admission. A plan change invalidates the old signal, not unconsumed waits. If the reviewer adds work, recheck peer waits against the new revision and register a fresh review wait before ending the run. Eligible peers can resume within the wake limits without another invitation.

Only the current reviewer can confirm that the evidence meets the user's criteria. In one transaction recheck the assignment, readiness and exact revision, seal the objective, retire its remaining waits and save the pending report. Missing evidence, authority or review leaves work pending. Reopening requires explicit user direction and a new revision.

Deliver the report as a result, never user input or approval for external actions. Retry with the saved delivery ID. A replacement gets a fresh ID only for a pending report. In one transaction verify the sealed revision, current assignment, access and absence of a receipt, append the report to the reviewer's DM and record the receipt. Key it by objective and sealed revision so neither reassignment nor restart can duplicate the report.

## Alternatives considered

- **A user-managed participant panel.** It makes the user build the team and carry results between agents. It does not let peers take work from one another.
- **A permanent captain or a central dispatcher.** Every handoff would depend on an extra agent. Here the reviewer is responsible for the answer, not for relaying each task.
- **Infer the Board from a shared transcript.** Messages cannot settle a race between claimants, and sharing private history would change who can read it.
- **Expire claims on a timer.** Expiry does not prove that a command stopped. A new owner could repeat an external effect.

## Consequences

The group is the audience for both shared surfaces. Two objectives in the same group are not private from one another. A team needs a new authorization path, durable attempts and recovery, not a second agent runtime. The audience check applies even to unrelated starts while protected history exists. Other ordinary requests, worker tasks and rooms without a Board keep their existing behavior.

## Rollout

Ship the server contract before enabling the client. Use distinct, versioned operations. Older clients can open individual threads, but no older operation may bypass audience, membership or deletion checks. Do not infer objectives, grants or completed work from existing groups, directed messages or private histories.

Before rollback, stop new work, settle starts, attempts, waits and deliveries, then stop the server. Even a Room-aware server that passes the [compatibility checks](../runbooks/roll-back-before-thread-requests.md#check-compatibility) must not open protected Room or Board history unless it enforces the approved audience, including on restore. If it cannot, preserve the database and attachments offline. Restore only a compatible backup without that history and with the owner's approval. Otherwise stay on the newer server.

## References

- [Room membership](../../../packages/agent-loop/src/room-schema.ts), [post delivery](../../../packages/agent-loop/src/room-posts.ts) and [listening](../../../apps/server/src/room-listening.ts)
- Swarmory at `bf676c5`: [operator and agent tools](https://github.com/vtrivedy/swarmory/blob/bf676c56637ca947f1b8f75e367c29d838d2a6ac/docs/cli-and-mcp.md), [extension defaults](https://github.com/vtrivedy/swarmory/blob/bf676c56637ca947f1b8f75e367c29d838d2a6ac/docs/extensions.md) and [task board](https://github.com/vtrivedy/swarmory/blob/bf676c56637ca947f1b8f75e367c29d838d2a6ac/swarmory/extensions/task_board.py). Swarmory separates the operator from agents and offers its board as an extension. Here the agent receiving the objective participates, and the Board is how the team coordinates.
