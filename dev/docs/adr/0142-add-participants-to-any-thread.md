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
3. A client supplies a creation key, not the ID of the new thread. The server assigns and returns the thread ID for all follow-up work. A successful addition consumes the key permanently. Never attach an existing thread or reuse the key for a different origin or definition. An exact retry returns the saved thread ID without edits while both threads and the original link still exist, even if collaboration is off or the link is temporarily unavailable. This confirms creation, not permission to write. If either thread or the link is gone, return a definitive error that the addition is no longer available. Never recreate the thread or link. Preserve the original client key in live and retired records for repair. If a legacy catalog has lost the evidence needed to prove which keys were consumed, keep exact confirmations where possible but refuse unmatched additions.
4. A link is visible only while both endpoints are unarchived, writable coordinators in the same available project. Workers and side chats cannot join. Archiving either endpoint suspends the link. Restoring one leaves it suspended while the other remains archived. Deleting either endpoint drops the link, not the other thread or its history. Stopping one never stops the other by association.

Compare the checkout directory identity and, for Git, the branch and HEAD before and after preparing instructions. Refuse the addition if the snapshot changes. This check is separate from automatic branch ownership.

Let a participant share a verified automatic checkout even if the origin adopted it without owning the branch. Keep the recovery records while any thread still uses the checkout. Even after the origin is deleted, the server can [recover a missing checkout](0104-recover-workspaces-from-verified-checkouts.md) for the participant without a live link. Restore automatically only if the participant's project and path match the saved checkout and local Git history verifies the [recorded branch ownership](0055-manage-automatic-worktree-branches.md). Sharing and recovery neither transfer ownership nor grant authority to rename or delete the branch.

### The shared surface

5. From the starting thread the user sees the participants, directs a message to one of them, follows that work and can open the separate thread and return. Ordinary messages still go to the original agent. A participant's private composer remains independent.
6. A directed message is the user's own text, with the usual authority and limits of user input. Its destination is a separate field, not a mention. Accept no structured mentions or attachments and reject written thread and group reference markers on this path. Adding or addressing a participant never grants recall, copies a prompt or changes the project's [history policy](0120-mention-threads-and-groups-by-identity.md).
7. Link the directed input to its conversation. Use a stable input ID for retries. Only a directed launch for that conversation and input ID may accept the exact pending receipt. Ordinary launches cannot admit it. Check the link, collaboration setting and eligibility of both endpoints when queuing and again in the transaction that accepts the receipt. If the acceptance check fails, withdraw the pending input. Do not interrupt another run or silently answer a question. A receipt does not mean a run started or finished. If launch is interrupted before acceptance, the same pending receipt can be retried before restart. On restart, withdraw directed inputs that never reached a run rather than sending them later.
8. Let the user follow the roster without loading exchanges. When the watched thread is archived or its project is removed, emit an empty view on an established watch and keep it open for restoration. Reject a new watch during suspension. End an established watch if the watched thread is deleted.

   The full view shows the latest 50 exchanges across participants, based on directed inputs and their runs, not the latest message in each thread. Read the first settlement of each input and the accepting run's relevant events without replaying its history.

   Follow successive background waits only while the exchange owns the work. Track continuations only for an exclusive directed run or a follow-up whose report contains only waits owned by the exchange. Use the same rule in repair. A mixed run, private takeover, answered question, pause, cancellation or failure contributes status, not an answer. Only the final successful result can contribute an answer, never an interim one. If cancellation or private takeover ends the exchange, later activity cannot change that outcome. Older work remains in the participant's thread.
9. Returning an answer does not run the original agent or add the exchange to its model context. The user can share a result with that agent as a [notice](0130-send-one-way-notices-between-threads.md) from the participant. At sharing time the server checks both endpoints, their direct link and the collaboration setting. It selects the eligible answer for that participant and input, not text supplied by the caller. A notice is quoted, bounded and idempotent. It never counts as user input, approval or an answer to a question. It does not wake an idle thread.
10. Turning off [collaboration](0113-limit-thread-coordination-by-rules-instead-of-grants.md) blocks new additions, directed sends and sharing. It does not erase past work or revoke input already admitted to a run. The user can still open the individual threads. Agents do not gain a tool to read the user's aggregate view.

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
