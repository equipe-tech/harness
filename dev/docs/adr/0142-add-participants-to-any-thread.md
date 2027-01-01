# ADR-0142: Add participants to any thread

**Date:** 2026-12-31

**Status:** Proposed

## Context

A user can discover halfway through a conversation that a second agent could investigate a failure or review a change. The user already has a place to work, a link to it and a run that may still be open. Choosing a different kind of conversation up front, moving the thread into a group or asking the first agent to delegate all change what the user can do next.

Harness keeps [one history per agent](0011-keep-one-history-and-cache-provider-sessions.md). An [independent coordinator](0107-coordinate-independent-threads-through-requests.md) can outlive the thread that started it. A [group room](0137-share-a-room-between-the-threads-of-a-group.md) gives every current member access to its log, including posts addressed to someone else. Neither the user's intent to add a reviewer nor the project's existing sidebar organization implies that access.

Orca separates work from the attempts to execute it. Eta lets the user address an agent in a conversation. These are useful distinctions, not reasons to import a task runtime or adopt a default leader. Letta tested three coordination patterns, all with a leader. Its results suggest a benefit from direct communication between workers on long tasks. They do not establish that removing the leader helps.

## Decision

Every ordinary thread can receive participants. Keep the same thread as the user's starting point and give each added agent its own independent thread. Participation is a link, not a mode, an inference history or a position of authority.

### Membership

1. A solo thread needs no room, group or extra record. The first addition creates a link from the existing thread to a new idle coordinator in the same project and checkout. It does not post a synthetic message, switch branches or interrupt the starting thread. The user can add more participants later, including from a participant's own thread.
2. Only the user creates these links. Each new participant has one origin. It loads its own instructions and selected settings, starts with an empty history and has its own runs, questions, workers and provider session. Sharing a checkout means edits are visible to both agents. It is not a sandbox.
3. The catalog saves the new thread and link in one transaction. The commit consumes the participant ID permanently. The catalog retains that ID independently of the link. Never attach an existing thread or reuse the ID for a different origin or definition. On an exact retry, return the same ID without edits only if both threads and the original link still exist. This confirms creation, not permission to send. If the link or either thread is gone, return a final “link no longer available” error, not an unconfirmed write. Never recreate the thread or link.
4. A link is visible only while both endpoints are unarchived, writable coordinators in the same available project. Workers and side chats cannot join. Archiving either endpoint suspends the link. Restoring one leaves it suspended while the other remains archived. Deleting either endpoint drops the link, not the other thread or its history. Stopping one never stops the other by association.

Keep the recovery records for a shared managed checkout while any thread still uses it. Even after the origin is deleted, the server can [recover a missing checkout](0104-recover-workspaces-from-verified-checkouts.md) for the participant without a live link. Restore automatically only if the participant's project and path match the saved checkout record and the server verifies the [recorded branch ownership](0055-manage-automatic-worktree-branches.md) against local Git history. Recovery neither transfers ownership nor grants the participant authority to rename or delete the branch.

### The shared surface

5. From the starting thread the user sees the participants, directs a message to one of them, follows that work and can open the separate thread and return. Ordinary messages still go to the original agent. A participant's private composer remains independent.
6. A directed message is the user's own text, with the usual authority and limits of user input. Its destination is a separate field, not a mention. Accept no structured mentions or attachments and reject written thread and group reference markers on this path. Adding or addressing a participant never grants recall, copies a prompt or changes the project's [history policy](0120-mention-threads-and-groups-by-identity.md).
7. Record the conversation ID on the recipient's queued input. Check the link, collaboration setting and eligibility of both endpoints at the write. Use a stable input ID for retries. Do not interrupt another run, silently answer a question or claim that a receipt means completion.
8. Build the user's view from those inputs and the outcomes of their runs, not from the latest message of each thread. The view shows the latest 50 exchanges across participants. A successful run can contribute its final answer. Follow only its own background waits. A mixed run, private takeover, answered question, pause, cancellation or failure contributes status, not an answer. Older work remains in the participant's thread.
9. Returning an answer does not run the original agent or add the exchange to its model context. The user can share a result with that agent as a [notice](0130-send-one-way-notices-between-threads.md) from the participant. At sharing time the server checks both endpoints, their direct link and the collaboration setting. It selects the eligible answer for that participant and input, not text supplied by the caller. A notice is quoted, bounded and idempotent. It never counts as user input, approval or an answer to a question. It does not wake an idle thread.
10. Turning off [collaboration](0113-limit-thread-coordination-by-rules-instead-of-grants.md) blocks new additions, directed sends and sharing. It does not erase past work or revoke an input the user already submitted. The user can still open the individual threads. Agents do not gain a tool to read the user's aggregate view.

### Relationship to other decisions

- [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md) still governs delegated workers. A worker is accountable to its coordinator. A participant is not a worker, a [side chat](0131-ask-beside-a-running-thread-in-a-side-chat.md) or a fork of the origin.
- [ADR-0107](0107-coordinate-independent-threads-through-requests.md) still governs agent requests. This adds a user-created relationship between independent coordinators. It is not a synthetic request from the first agent. The group defaults of `start_thread` do not apply.
- [Proposed ADR-0137](0137-share-a-room-between-the-threads-of-a-group.md) still owns the group log, watches and wake budget. A thread can participate in a conversation and belong to a group. Neither membership implies the other. No group is created, moved, enabled, cleared or exposed by adding a participant.
- [Proposed ADR-0138](0138-give-each-project-a-captain.md) addresses a different choice: appointing a planner for a project. This decision makes neither that appointment nor a room host a prerequisite for collaboration. The origin gains no special tools, standing orders or ownership of the work. A future project role must enforce its own restrictions on eligibility.

## Alternatives considered

- **Put several agents in one history.** This would mix private inputs, confuse authorship and bind unrelated work to one run and provider context.
- **Turn on the existing group's room or create a group automatically.** This would expose a pre-existing log or change membership, sidebar placement and watches. Moving a last member could destroy a room.
- **Keep a second copy of every exchange.** An independent log would need reconciliation on retries, edits to membership and deletion. At this stage the directed input and its bound run already identify the exchange.
- **Require a captain to relay each message.** That makes the user pick a leader before the work calls for one and spends a run on each relay.

## Consequences

The user keeps one point of return. The shared surface is a view, not a transcript that every agent can read. An answer shared as a notice remains in the receiving history under the existing retention rules. Deleting the participant removes its exchanges from the view; it cannot retract text already delivered elsewhere.

The first stage covers new agents, not attachment of existing threads, broadcasts or autonomous routing. Coordinators can already exchange requests and notices, and room members can post in their room. Later decisions can associate leadership with an objective, route bounded peer exchanges through participant links, show tasks and dependencies on a board, or add optional bots. Each needs explicit rules for authorship, access, lifecycle and cost. A participant link alone confers none of them.

## Rollout

Land the catalog, shared checkout recovery, guarded submission and read projection before enabling the client. Use distinct RPCs so an older server cannot silently fall back to ordinary creation or input. Existing threads and room logs need no conversion. An older client can still use each independent thread. Rolling back the client hides the relationship without deleting the threads.

## References

- [Orca orchestration at `594fe53`](https://github.com/stablyai/orca/blob/594fe53b6e3afc3cdab79367dbd6e4c0ef7834b1/docs/site/content/docs/cli/orchestration.mdx)
- [Eta product model at `c1f65bd`](https://github.com/0xfe-project/eta/blob/c1f65bd5b5d28155a70597ea7213da13c66ecfe4/docs/architecture/product-model.md)
- [Studying Swarm Architectures](https://www.letta.com/blog/studying-swarm-architectures/), Letta, as published on 2026-12-29
- [Room membership](../../../packages/agent-loop/src/room-schema.ts), [request outcomes](../../../packages/agent-loop/src/thread-requests.ts) and [thread notices](../../../packages/agent-loop/src/thread-notices.ts)
