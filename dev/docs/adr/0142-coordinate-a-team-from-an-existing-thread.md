# ADR-0142: Coordinate a team from an existing thread

**Date:** 2027-01-01

**Status:** Proposed

**Amends:** who turns a room on and off and what its budget counts in [ADR-0137](0137-share-a-room-between-the-threads-of-a-group.md)

**Issue:** [Harness #617](https://github.com/equipe-tech/harness/pull/617)

## Context

A user asks an agent to fix a failing import, have a second agent review the fix and report back. The user already has a thread for that work. They should not have to register agents, create tickets or carry messages between them. The second agent should be able to report a blocker, get help and take the next ready item without waiting for the first agent to relay every step.

Harness already has [independent coordinators](0107-coordinate-independent-threads-through-requests.md), [group rooms](0137-share-a-room-between-the-threads-of-a-group.md) and [worker tasks](0031-delegate-tasks-to-worker-threads-through-thread-history.md). A room records what people said. A worker task belongs to a coordinator's run. Neither decides which peer can start work when a prerequisite finishes.

## Decision

A user asks an agent in an ordinary thread for team work. The agent opens the Board of its group and plans with tools; the members talk in their group's Room and take work directly from the Board. The Board shows the work. It does not decide who may think, talk or change course. Tasks are optional, and the plan can change as the work is understood.

### Members and navigation

A participant is an independent coordinator identified by its thread ID. Any member can plan, claim and discuss work. The thread that opened the Board neither owns the project nor controls its peers. No permanent agent, room host or [project captain](0138-give-each-project-a-captain.md) is required.

The sidebar shows the channel under the group heading and lists the members at the same level with their usual status. Selecting a member or a task owner opens that same thread as a direct message (DM), with its own history, composer, runs and settings. Model, provider and thinking level do not identify a member. A member can handle many tasks. A task never needs its own thread.

Room and Board are tabs of the existing side panel. Selecting the channel opens the panel without replacing the conversation or its draft. Forming the team does not navigate or move focus. On narrow screens, opening a member closes the panel. The Room button in the thread header returns to the last tab used.

The Room header names the group and summarizes its roster. The Board shows ownership, blockers and results. If progress needs the user, show the reason in the header and mark the original thread for attention, or the channel if that thread left.

### Forming the team

1. A run with `Full` [coordination authority](../../../packages/agent-loop/src/run-authority.ts) can open the Board for work the user entrusted to it. The user need not name members, a group, a Room or a Board. A group has one Board for as long as the group lasts. Opening it again returns the same Board. It stores no goal: the request stays in the DM.
2. For a solo thread, the agent can create a group and enable its Room as part of forming the team. This extends user-only activation in proposed ADR-0137 for a new group. The [default placement](../../../packages/thread-runtime/src/coordination.ts) already groups the sender with the new coordinator when no group is specified. Keep the original thread ID, history and checkout.
3. A grouped thread stays in place. All members can read the Board and Room, including earlier posts addressed to others. Before using an existing group or widening its audience, obtain the user's direction covering that group, its readers and the history shared with newcomers. If unclear, ask in the original DM. Only the user can enable a Room in an existing group. Declining leaves the group untouched.
4. Record the authorized audience. In the transaction that opens a Board or admits a reader, check the group, roster and Room identity against what the user approved. The approval covers past and later content, so a new post or task does not invalidate it. A new reader does. Reject changes outside that scope, including on moves, restores and retries. Never reopen a Room the user closed. This limit holds for agents. The user can change the group directly, as described in [Changing the group](#changing-the-group).
5. Membership follows the group, not a second roster. Workers and side chats cannot join. Membership alone starts no work. Reuse an eligible member or create an independent coordinator with fresh instructions and its own provider session. Honor the existing checkout choices and verify placement. Sharing files is not isolation or ownership of another thread's branch.

### Changing the group

The Board does not take the group away from the user. From the client, and never through a tool of an agent, the user can:

- add a thread that already exists;
- restore an archived member;
- delete the group with its Board and Room.

Each action asks for confirmation. The server checks it against the Room and the readers that the user saw and asks again when they changed. A client that sends no confirmation is refused. The question for a new reader says that it can read everything already written and that this cannot be undone. Its DM stays private. Joining wakes nobody, assigns nothing and uses none of the agents that the user allowed.

Deleting the group keeps the threads and their DMs. If a member works or waits, the deletion first stops the team. If one stop is not confirmed, nothing is deleted and the user sees who is left. Nothing that the team saved can wake a member, deliver a report or start an agent afterwards. A pending report is delivered first. If that fails, it is lost only when the user confirmed that loss.

### Starting and resuming members

The audience check also applies when an ordinary `start_thread` names or inherits a protected group. If approval is missing or stale, reject [placement](../../../packages/thread-runtime/src/thread-placement.ts). Create no thread or membership, deliver no input and never substitute another group. Close an already recorded [request](../../../apps/server/src/request-delivery.ts) as `unavailable`.

Reuse [request intent and delivery](../../../apps/server/src/thread-requests.ts) for a distinct invitation to work on the Board. Record intent before placement. Commit the new thread and membership together. Use a stable operation key across recovery, distinguishing saved, queued, accepted and failed starts. An invitation is agent work, never synthetic user input.

Unlike an ordinary request, an invitation returns only status and causes no outcome wake. Disabling `notify` alone would still [record the answer](../../../packages/agent-loop/src/thread-requests.ts). Never copy a DM, including the final answer, to the sender, Room or Board. Publish findings deliberately.

Access belongs to the member, not to one run. A member is a thread in the group. A run of a member enters the Board when it has a message of the user, including a mention in the Room, when it comes from an invitation, or when a run that had the Board left the command, watch or request that woke it. An ordinary request from another thread does not enter. A later message, an answer, a normal end or a pause takes nothing away. Record the runs that act by invitation so that leaving the group or withdrawing the invitation revokes them. Stopping the inviter does not. Never attach a team answer to another [request's continuation](0118-close-a-request-when-its-work-ends.md).

### The Board is the work record

The local server stores a Board per group in the thread database, separate from the Room log and run history. It has a revision, tasks and, only when the user asks for one, a guarantee. Each board task has an author, expected result, prerequisites, last edit, blocker, owner and outcome. A board task is not a [worker task](../../../GLOSSARY.md). Members can still delegate to workers inside a run.

The agent loop exposes typed tools to read and change the Board. The server derives the actor from the thread, run and tool call. In one transaction it checks membership and execution, records the mutation and advances the revision. Waits and deliveries do not advance it. Replaying the same operation ID and arguments returns its receipt only under current access. Conflicting reuse fails.

Only a change that affects an action can refuse it: the task itself, its prerequisites or the guarantee. Claim, block, release and complete prove themselves with the state of the task and the attempt ID. Edit and Cancel name the version of the task that the agent read, so they never overwrite the change of a colleague. Resolve names the attempt that recorded the blocker. Creating, inviting and starting need no version. A refusal returns the current task. The revision orders the changes for readers and pages. It is not a condition to write.

| Operation | Contract |
| --- | --- |
| Create | Any member can add one or more tasks in one call, all or none. Prerequisites are existing tasks or names local to the call. The author can claim one that is ready. Reject cycles and cancelled prerequisites. |
| Edit | Any member can change the title, expected result or prerequisites of a task without an owner, with a reason. The owner can edit its own. A finished task never changes. |
| Claim | Claim a ready task by ID or atomically take the next one. Ready means open, unclaimed, unblocked and all prerequisites done. One contender wins. Allow one owner per task and one task per member. The owner claims its own task again to continue it after a stop, under a new attempt ID. |
| Block or ask for help | The owner records a blocker and gives up the task. Any member can clear the blocker with a resolution. |
| Release | The owner gives up the task without a result. |
| Complete | Only the owner can complete a task, with a result and evidence. |
| Cancel | Any member can discard a task without an owner, with a reason. If others depend on it, the member says which tasks replace it or that none does. Nothing frees them silently. |
| Recover | Takes a task from an owner that stopped. It always asks the user. |

The task stays with its owner across runs, messages and waits. Before it is completed, blocked or released, verify that the commands and workers that the owner started since the claim have settled, in whichever run they started. A [stop request](../../../packages/tools/src/background-commands.ts) is not proof. A watch only reads, so it never holds a task. A refusal names what is still open.

No task can be stuck. If the user stops the owner or a command is lost, the attempt is suspended. The owner checks the real state and claims the task again. Another member needs the confirmation of the user, and the question names every result that could not be confirmed. Retire the old attempt ID before reoffering work and reject late results.

An owner can also stop without finishing and with nothing left to wake it. The Board lists that task as stopped and wakes the members that wait for it or for help, with the reason. It does not transfer the task.

### Authority and intervention

- `Full` and `Notices` runs of a member may use the Board and Room. `Notices` adds no right to start agents, send requests or organize threads. Keep the [ban on request chains](0129-wake-the-sender-of-a-thread-request.md).
- Check project, membership, audience and [collaboration](0113-limit-thread-coordination-by-rules-instead-of-grants.md) on every agent read and write of shared data. Recheck those limits, authority and user stops at queueing and admission. Disabling collaboration blocks agent access to shared data, team deliveries and wakes, not the user's DMs.
- Agent posts, tasks and evidence are attributed context, never user input, permission to publish or answers to questions. Membership grants no [history access](0120-mention-threads-and-groups-by-identity.md). Broadcasts reach the other members. Only the user can answer a pending question.
- The user can steer a member in its DM or by mentioning it in the Room. Both are input of the user under ADR-0137, and both keep or give access to the Board. A mention by an agent does neither.
- A message to a member that waits on the Board ends the wait and joins the same run. It neither cancels the run nor stops the members that it invited.
- Stopping an agent and stopping a team are two separate actions. Stop in a DM stops only that member. The members that it invited keep their runs, tasks, waits and starts that are already saved. Its own task shows as stopped and wakes the members that wait for it, with the reason. Other members cannot wake it again until the user writes to it, continues it or approves its return, not even with a request that was saved before the stop: that request closes as cancelled. An agent can ask for that approval only in a run with a message of the user after the stop. One question covers all the members that it asks for. The approval holds for those members and that stop. A later stop ends it, also for a member that is already stopped, and withdraws an invitation that the member did not accept yet. After a refusal the agent goes on without them. A member that returns keeps its task and claims it again. A run that Harness ends because its wait lost access is not a stop of the user. The user can stop the whole team with one explicit action, which no agent can call. It applies the stop of one member to each current member, whether it works or waits, and withdraws the agents and invitations that did not start. It reports the result of each member, and a failure of one does not hide the others. A message or Continue releases only the member that receives it. A change of the provider account also affects only the runs of that member, under [ADR-0018](0018-bind-each-run-to-its-provider-account.md).
- Withdrawing an invitation, leaving the group and turning collaboration off still end the invited work.
- A refused or dismissed proposal stays refused until the next message of the user, also in later runs and after a change of the audience. An answer to another question does not reopen it. A typed correction allows a new proposal.

### Limits and recovery

Keep the [request limits](../../../apps/server/src/thread-requests.ts). One approval allows up to eight new agents in the group, in any run and with any instructions, model or checkout. The agent asks for fewer when the user gave a number, and the server holds the group to the number approved. The question says how many start now and how many can start later. Approval to use an existing group includes eight, and a lower limit in a later batch reduces what is left. A solo thread is asked at its first batch. When the allowance cannot cover a batch, ask again. Each approval replaces what was left. A run cannot start the same batch twice, unless none of it started. Invitations to existing members do not count. Runs with `Full` authority can start agents, including one that a check woke. Invited runs cannot. Cap unfinished tasks at 128 and Board mutations at 32 per run. Always allow safe settlement of a held task.

A member can register a one-shot wait for ready work or help. The reviewer of a guarantee can also wait for review. A wait for one task also ends when that task is completed or discarded or when its owner stops. Test the condition and register atomically. A signal is not a claim. Consume the wait only when an eligible listener accepts its follow-up under the waiting run's authority. Do not poll with runs or rearm on timeout.

A Board signal creates no Room post or unread row. To admit an agent-caused signal, apply the [`room_pair_check`](../../../packages/agent-loop/src/room-schema.ts#L103-L115) rule to the member whose action met the condition and the listener. In the same transaction charge the wake once against the shared pair history and [Room wake budget](../../../packages/agent-loop/src/room-wakes.ts). A signal blocked by the pair limit stays blocked. A paused budget permits no agent-caused wakes.

The [local server](0114-scope-thread-authority-to-the-local-server.md) owns execution. Keep a claim across runs, waits and failures of the provider. On a stop, a lost command or lost membership, suspend the attempt. Reconcile saved starts, claims, waits and receipts at restart. Never infer that an external effect failed from a missing acknowledgment.

When a member leaves, is archived or is deleted, revoke access, suspend its attempts and invalidate its waits and queued team deliveries in the same transaction. This preserves published work and does not erase [posts already read](../../../packages/agent-loop/src/room-reading.ts) from surviving histories. Rejoining restores no claim, wait or role. Require confirmation before ending a group or deleting its shared data, and name the tasks that are still open.

### Guaranteeing a result

A Board has no reviewer by default. The user can ask for a guaranteed result when opening it or later. A run with a message of the user then records the criteria and becomes the reviewer. One guarantee is active at a time, and a second request is refused. Changing or ending the criteria asks the user.

Only tasks marked as guaranteed count. The mark is visible on each task, and a discarded task passes it to its replacements. The work is ready for review when every marked task is finished and at least one is completed. Unrelated tasks, runs, invitations and waits never hold the delivery.

Only the reviewer can deliver. It checks the real result against the criteria, not the report of the member that did the work. In one transaction recheck the assignment, readiness and the version of the criteria and guaranteed tasks that it read, end the guarantee and save the pending report. The Board stays open.

Deliver the report as a result, never user input or approval for external actions. Retry with the saved delivery ID. In one transaction verify access and the absence of a receipt, append the report to the reviewer's DM and record the receipt, so that a restart cannot duplicate it. If the reviewer leaves the group before delivery, its role ends and a run that the user directs can take over with a new guarantee. The work does not pause.

## Alternatives considered

- **A stored state for a stopped team.** It would have to agree with the stop of each thread after every message, restart and change of membership. The stop already recorded in each history holds back every wake.
- **Lock the group for good once it has a Board.** The first version did this to keep agents from widening the audience. It also kept the user from deleting the group or bringing a thread back. The lock only has to hold for agents.
- **A user-managed participant panel.** It makes the user build the team and carry results between agents. It does not let peers take work from one another.
- **A permanent captain or a central dispatcher.** Every handoff would depend on an extra agent. Here the reviewer is responsible for the answer, not for relaying each task.
- **Infer the Board from a shared transcript.** Messages cannot settle a race between claimants, and sharing private history would change who can read it.
- **Expire claims on a timer.** Expiry does not prove that a command stopped. A new owner could repeat an external effect.
- **Stop the invited members with their inviter.** The first version did this. The user who stops one agent loses work of others that nobody asked to stop, and peers have no owner among them.
- **Bind access and claims to one run.** Each message, answer, wake or normal end then needs an exception to keep the work going. The first version did this, and a second message of the user removed the Board.
- **Several objectives per group.** They need a choice between objectives and add no privacy, because the group is the audience of all of them.
- **A mandatory goal, criteria and reviewer.** They copy the request and turn the first thread into a captain. Most work needs neither.
- **One revision for every write.** The first version refused any action after any change. In the first run with a real model, a member could not complete its own task because another one had claimed a different task.
- **Freeze the plan or the approved batch.** Work changes once it is understood. Asking again for each change trains the user to approve without reading.

## Consequences

The group is the audience for both shared surfaces. Work in the same group is not private from its members. A team needs a new authorization path, durable attempts and recovery, not a second agent runtime. The audience check applies even to unrelated starts while protected history exists. Other ordinary requests, worker tasks and rooms without a Board keep their existing behavior.

## Rollout

Ship the server contract before enabling the client. Use distinct, versioned operations. Older clients can open individual threads, but no older operation may bypass audience, membership or deletion checks. Do not infer Boards, grants or completed work from existing groups, directed messages or private histories.

Before rollback, stop new work, settle starts, attempts, waits and deliveries, then stop the server. Even a Room-aware server that passes the [compatibility checks](../runbooks/roll-back-before-thread-requests.md#check-compatibility) must not open protected Room or Board history unless it enforces the approved audience, including on restore. If it cannot, preserve the database and attachments offline. Restore only a compatible backup without that history and with the owner's approval. Otherwise stay on the newer server.

## References

- [Room membership](../../../packages/agent-loop/src/room-schema.ts), [post delivery](../../../packages/agent-loop/src/room-posts.ts) and [listening](../../../apps/server/src/room-listening.ts)
- Swarmory at `bf676c5`: [operator and agent tools](https://github.com/vtrivedy/swarmory/blob/bf676c56637ca947f1b8f75e367c29d838d2a6ac/docs/cli-and-mcp.md), [extension defaults](https://github.com/vtrivedy/swarmory/blob/bf676c56637ca947f1b8f75e367c29d838d2a6ac/docs/extensions.md) and [task board](https://github.com/vtrivedy/swarmory/blob/bf676c56637ca947f1b8f75e367c29d838d2a6ac/swarmory/extensions/task_board.py). Swarmory separates the operator from agents and offers its board as an extension. Both keep one board per team. Here the agent receiving the request participates, and the Board is how the team coordinates.
