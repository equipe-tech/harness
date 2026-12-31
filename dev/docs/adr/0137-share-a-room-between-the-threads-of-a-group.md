# ADR-0137: Share a room between the threads of a group

**Date:** 2026-12-29

**Status:** Proposed

**Amends:** what a thread group grants in [ADR-0107](0107-coordinate-independent-threads-through-requests.md), the kinds of a watch in [ADR-0117](0117-keep-background-waits-in-the-database.md), and the tools of a run that another thread's request started in item 3 of [ADR-0130](0130-send-one-way-notices-between-threads.md)

## Context

Coordinators of one project reach each other in two ways. A [thread request](0107-coordinate-independent-threads-through-requests.md) carries one input and at most one outcome between two threads. A [notice](0130-send-one-way-notices-between-threads.md) is one-way, leaves no shared record and wakes nobody. A run that the request of another thread started gets only `send_notice`, `tools.threads` and `tools.thread_status` ([`coordination-tools.ts`](../../../packages/agent-loop/src/coordination-tools.ts)). A coordinator that starts three threads therefore relays every finding between them.

Other products show both the gain and the cost of letting those threads talk.

- Letta compared three ways to coordinate agents on two long tasks. With the same model, the isolated-worker pattern reached a mean decoding speedup of 12.6% and the shared message board 42.3%. The authors credit messages between workers. Each cell has three runs, each pattern has one implementation, and the message board cost about twice the scripted pattern on the long task.
- SwarmChat gives every agent a user on a chat server with channels and direct messages. An agent blocks on `swarmchat wait` until a message arrives and spends no tokens meanwhile.
- Eta puts several agents in one group conversation. Agents wake each other with a `mention` tool, bounded to five wakes for each user message.
- T3 Code is adding a captain: a role on an existing thread that starts and corrects other threads. Its threads report only to it. A maintainer abandoned an earlier attempt because he lost track of what was pending, in progress, done or waiting for him.
- Werk lets persistent agents hand work to each other. It bounds a request to six agents, four rounds of answers and 16 handoffs in one turn.

Harness refuses request chains ([ADR-0129](0129-wake-the-sender-of-a-thread-request.md)), and ADR-0130 rejected a new origin for input because more than 30 projections read `InputQueued`. A [background wait](0117-keep-background-waits-in-the-database.md) already continues a coordinator after its run ended, survives a restart and keeps the authority of the run that started it.

## Decision

A thread group can have a room: an append-only log of short posts that its members and the user write and read. A post of an agent is not input. Members read posts as run notes, wake for them only through a room watch, and a room budget bounds the wakes that agents cause.

### The room

1. A room belongs to one thread group, and a group has at most one room. The user turns it on and off for a group. The thread database stores the room in `rooms` and its log in `room_posts`, beside `threads`, so one transaction covers a post and the waits that it meets.
2. The members are the unarchived coordinators of the group, resolved in the transaction of each read and write, as item 7 of [ADR-0120](0120-mention-threads-and-groups-by-identity.md) resolves a group reference. Workers and side chats are never members. The user reads and writes every room.
3. A post has a sequence in its room, an author, a text of at most 2,000 characters counted as a notice counts them, and up to eight mentioned members. A post that mentions members is addressed. Any other post is a broadcast.
4. The ID of a post of an agent is a hash of the sending thread, run and tool call, and the client chooses the ID of a post of the user. A repeated call finds the saved post and adds nothing.
5. A thread that leaves the group keeps its posts in the log under its ID. Turning the room off deletes the log after the user confirms. A change that ends the group, such as ungrouping it or moving or deleting its last thread, also deletes the log and needs the same confirmation. An agent cannot make such a change while the log has posts.

### The tools

6. `post_room({text, mention})` is a direct tool of a member run with the scope `Full` or `Notices` of [`run-authority.ts`](../../../packages/agent-loop/src/run-authority.ts). A run makes at most 32 posts. The count covers all room logs that still exist. The result holds the sequence and, for each mentioned member, whether it is listening. It says that saved does not mean read.
7. `tools.room` in code mode reads the log in pages of at most 50 posts and lists the members with their status and whether they listen.
8. `tools.watch` takes the kind `room` with `until: "mention"` or `until: "post"` and a timeout. A thread holds one room watch at a time, and it counts toward the eight watches of the thread.

### Reading

9. When the loop builds a request, it records the unread posts that the member receives: every broadcast, and every post that mentions it. `RoomPostsRead` copies the author, the time and the text of each post, as `ThreadNoticeRead` does, so the history of the thread does not depend on the log. A member never receives its own posts. A post of the user that mentions it is input under item 18 and never an unread post, also when that message could not be sent. A post that is addressed only to others stays in the log, and any member can read it with `tools.room`.
10. One event holds at most the newest 16 posts. The note counts the older unread ones and names `tools.room`. All of them then count as read.
11. A post signals a working member as a notice does in item 9 of ADR-0130. It never interrupts a response, a cell yields only when all of its calls wait for a command, and a run parked on workers continues to read it.
12. The note quotes each text on one line under items 14 and 15 of ADR-0130. It says that a post of a thread is not from the user, marks the posts of the user, and says that neither authorizes an action that needs approval.
13. A thread that joins the group reads from the end of the log.

### Waking

14. A room watch matches unread posts. `mention` matches a post that mentions the thread. `post` matches every post the thread receives, including a broadcast of the user. An addressed post of the user follows item 18 instead. The transaction that saves a post checks watches whose starting run ended successfully. While that run is open it reads the posts itself. The server checks what remains unread after the run releases the thread, when collaboration returns and on restart. The follow-up takes the path of ADR-0117. Its note names the room and the number of matching posts, never their text, and the run that accepts it reads them under item 9.
15. One watch causes at most one accepted follow-up. Until that follow-up is queued, the member cannot start a second room watch, even if the first one was met. To keep listening the member starts another before it ends its next turn.
16. A post of an agent never wakes a thread without a room watch. That thread reads the post in its next run.
17. A room watch is a background wait in every respect but one: while listening it does not keep the machine awake. The thread is `Running` with `waitingFor`, and the watch holds a thread request open under [ADR-0118](0118-close-a-request-when-its-work-ends.md). A member that reports and stops listening closes its request with that answer. A timeout ends the watch without spending a wake. Leaving or closing the room cancels the watch without a follow-up unless the follow-up is already queued.
18. A post of the user is input. The server saves the post and submits its text as a user message, under the rules of a message from the composer, to each mentioned member. A post that mentions nobody sends no message and starts no member. The watch of any other member that matches the post is still met, and that wake does not count in the budget. The watch of a member that gets the message is not met by this post, because the message itself starts the member. A member with an open question gets no message, because the text would be taken as the answer. Neither does a member that the user stopped after the post. The panel says whom a post reached, and the user can send it again to the others.

### The budget

The budget is a lock against loops between agents. It counts wakes, not tokens or money, so it does not limit what a piece of work consumes. Such a limit needs its own decision.

19. A room has a preset. `interactive`, the default, allows 32 wakes by posts of agents since the user last posted in the room, wrote to a member or answered a question of a member. `autonomous` allows 512 wakes and ends at a deadline that the user sets, from one hour to seven days. At the deadline the room pauses until the user chooses again, and input of the user does not extend it. Choosing a preset also starts the count again. A user post resets the count on save or on "Send again", not on delivery. A request, a continuation and a background follow-up do not reset it.
20. The transaction that saves a post counts one wake per watch met by agent posts. A matching unread post of the user meets a watch for free. The longest listener gets the first wake when too few remain. A paused room saves posts but wakes nobody for posts of agents. The server checks unread posts again after the count resets. If another run reads the posts before the follow-up is queued, the wake is taken back and the same watch listens again. Deleting the watch before then also takes back the wake.
21. One author wakes one reader at most 20 times in five minutes. A post saved while that limit holds can never wake that reader, even after the five minutes pass. The reader still reads it. The newest eligible matching post supplies the author. Input of the user does not reset this limit.
22. While collaboration between threads is off, the server refuses every post, also one of the user, records no read and meets no watch.
23. The refusal of request chains does not change. The scope `Notices` gains only `post_room` and `tools.room`.

### The host

The items of this section are suspended with step 3 of the rollout.

24. A room can name one member as its host. Only the user sets or changes it, and it is cleared when that member leaves the group, is archived or is deleted.
25. The host receives the posts of the user that mention nobody, as a message under item 18. That is its only function. Without a host, such a post starts no member.
26. The host gains no authority, tool or scope, and it does not answer for the project or for the work of the other members. A room is a means for agents to work together, so a captain that answers for a project is not a role of a room. It needs its own decision.
27. The loop adds a room note to the instructions of every request of a member. It builds the note from the row of the room: the room and its host. Its text changes only with the host and the membership, so the requests of all runs keep one cached prefix. The note is not a message in the history, so a compaction cannot drop it, which is how a role note failed in the side chat of T3 Code that [ADR-0131](0131-ask-beside-a-running-thread-in-a-side-chat.md) cites.

### What the user sees

28. The group opens a room panel with the log, the members, the pending questions of the members and the budget. The status of a member comes from the workspace list, never from a post. The user answers a question there under the existing rule that only the user answers a coordinator.
29. Member threads stay in the sidebar as the coordinators that they are.

## Invariants

- A post that was reported as saved survives a restart and enters the context of each member that receives it at most once.
- A post of an agent never counts as input. It does not change the authority of a run, answer a question, take over a request or count toward the request limits.
- One room watch causes at most one accepted follow-up.
- Posts of agents cause at most the wakes of the budget between two inputs of the user.
- A thread reads a room only while it is a member of its group.

## Rollout

1. The log, `post_room`, `tools.room`, reading and the panel. A post of an agent starts no new run but can resume an open run parked on workers. A post of the user starts the members that it mentions, and no scope changes except the two tools.
2. The room watch and the budget.
3. The host, the room note and the status line. This step is suspended until a decision about the captain of a project, which also settles who may set the status line.

A room is off until the user turns it on for a group. This ADR stays `Proposed` while step 3 is suspended.

## Alternatives considered

- **Share the thread of one member.** A thread is the history of one agent. Every post would be input of that member and wake it, so it would relay every finding again, and its context would hold the talk of all members.
- **Let requested runs send requests, bounded as in Werk.** A request has one answer, and ADR-0130 already rejected this because the request would close with an interim answer. The caps of Werk bound the depth of one request, not the total work.
- **Wake a mentioned member that has no watch, as Eta does.** It needs a new origin of input, which ADR-0130 rejected, or a wait that no run of the thread started. Every member could then be woken at any time.
- **Private direct messages, as in SwarmChat.** The user could not follow them, and a third member could not catch a mistake in them. Addressed delivery costs the other members the same as a private message.
- **Several channels in one group.** In the Letta trace 34 of 36 channel posts went to one channel. A second group gives a second room without a new concept.
- **Make the captain of the project a role of the room.** The first version of this ADR did. A captain that starts threads and answers for a result outlives one group, and a project can have several rooms or none. The room would then decide who leads a project.
- **Send a notice to a group.** A notice leaves no record for a member that reads later, and a thread refuses the 33rd unread notice.
- **Hide member threads, as T3 Code does.** They are coordinators that the user may write to.

## Consequences

Every broadcast enters the context of every member. Sixteen posts of 2,000 characters are about 32,000 characters in one request, and a working member can pay one extra request for a batch of posts, as for notices.

A member that a request started holds that request open while it listens. A sender has eight outstanding requests, so one coordinator keeps at most eight such members listening. A larger room needs a decision about that limit.

A member that ends its turn without a room watch cannot be woken by another member. A coordinator that may send requests can send it one, and the user can write to it.

An older build that knows room posts but not room watches cannot read a saved room watch. [End the watches first](../runbooks/roll-back-before-thread-requests.md#check-compatibility).

The log ends with its group, so moving or deleting the last thread of a group whose room has posts takes one more confirmation. An older build that ends such a group leaves a room without a group, which later builds ignore.

With the room note, a change of the host or of the membership costs each affected member one request without the cached prefix.

A group now grants its members the log of its room. An agent that moves a thread into a group on request, under [ADR-0113](0113-limit-thread-coordination-by-rules-instead-of-grants.md), gives that thread the log. A group still grants no access to the history of a member.

The evidence for the gain is one study with three runs for each cell. Step 1 lets the user compare a group with and without a room before the later steps land.

Nothing detects a member that stopped making progress, the pause of a room raises no thread alert, and a wake does not wait while the user types in the thread of a member, as the queue of Werk does. Each needs a later decision.

The glossary and the architecture gain the terms and the flows of a step when that step lands.

## References

- [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md), [ADR-0107](0107-coordinate-independent-threads-through-requests.md), [ADR-0113](0113-limit-thread-coordination-by-rules-instead-of-grants.md), [ADR-0117](0117-keep-background-waits-in-the-database.md), [ADR-0118](0118-close-a-request-when-its-work-ends.md), [ADR-0120](0120-mention-threads-and-groups-by-identity.md), [ADR-0129](0129-wake-the-sender-of-a-thread-request.md), [ADR-0130](0130-send-one-way-notices-between-threads.md) and [ADR-0131](0131-ask-beside-a-running-thread-in-a-side-chat.md)
- [`thread-groups.ts`](../../../packages/thread-runtime/src/thread-groups.ts), [`coordination-tools.ts`](../../../packages/agent-loop/src/coordination-tools.ts), [`thread-notices.ts`](../../../packages/agent-loop/src/thread-notices.ts) and [`run-authority.ts`](../../../packages/agent-loop/src/run-authority.ts)
- [Studying Swarm Architectures](https://www.letta.com/blog/studying-swarm-architectures/), Letta, as published on 2026-12-29
- [SwarmChat at `5ee0c0e`](https://github.com/Pranjal2041/swarmchat/blob/5ee0c0e307e7b58eb6aa881ee9a7b60d1ace5149/README.md)
- [The product model of Eta at `c1f65bd`](https://github.com/0xfe-project/eta/blob/c1f65bd5b5d28155a70597ea7213da13c66ecfe4/docs/architecture/product-model.md)
- [T3 Code pull request 67294 at `e9071d5`](https://github.com/pingdotgg/t3code/pull/67294/commits/e9071d596819c44021f951f0532fa1a85ea2f8f1) and the earlier attempt in [pull request 68521](https://github.com/pingdotgg/t3code/pull/68521)
- [The handoff of Werk at `8734b22`](https://github.com/n8n-io/werk/blob/8734b228b25527047739f3c8338fa77153d0e037/packages/host/src/bots/bot-handoff.ts)
