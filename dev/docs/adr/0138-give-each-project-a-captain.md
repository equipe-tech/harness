# ADR-0138: Give each project a captain that plans and delegates

**Date:** 2026-12-31

**Status:** Proposed

**Amends:** the ownership table and the default group of a new thread in [ADR-0107](0107-coordinate-independent-threads-through-requests.md), the completion rules of [ADR-0108](0108-complete-and-snooze-threads-without-archiving-them.md), item 4 of [ADR-0113](0113-limit-thread-coordination-by-rules-instead-of-grants.md), the limit of 32 requests in item 9 and the archive rule in item 12 of [ADR-0129](0129-wake-the-sender-of-a-thread-request.md), the access of a side chat in item 13 of [ADR-0131](0131-ask-beside-a-running-thread-in-a-side-chat.md), the alert and the unread result of a finished run in [ADR-0069](0069-share-thread-alerts-across-notification-channels.md), and the place of a thread in the sidebar in [ADR-0123](0123-order-threads-by-a-saved-position.md) and [ADR-0125](0125-place-threads-by-dragging-them.md)

## Context

A user who runs several threads of one project coordinates them alone. The user decides what goes to a new thread, opens each one to learn its state, answers its questions and remembers which pull request belongs to which request. Harness has the parts for this work: a coordinator starts threads and wakes with their outcomes ([ADR-0107](0107-coordinate-independent-threads-through-requests.md), [ADR-0129](0129-wake-the-sender-of-a-thread-request.md)), delegates to workers ([ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md)) and follows pull requests ([ADR-0119](0119-watch-a-pull-request-through-its-record.md)). Nothing says which thread answers for the project, and nothing records the work itself. A thread group has a name and members, but no goal, end or result.

The first version of [ADR-0137](0137-share-a-room-between-the-threads-of-a-group.md) made the captain a role of a room. That was dropped, because a room is one way to work on one piece of work, and a captain outlives it. ADR-0137 leaves the captain of a project to this decision.

Other products show what the role needs.

- T3 Code is adding a captain, called a lead in its code. It gets its own instructions and a short tool list. Its chat shows only what it sends to the user, and it joins the results of one request into one message. It stops review fixes after two rounds.
- An earlier attempt in T3 Code was abandoned, because its author lost track of what was pending, in progress, done or waiting for him. A user of the later one asks for the order between tasks, one small slice before the rest, and a graph of the work.
- A fork of T3 Code gives every thread of a captain the same standing rules. In Harness the user has to repeat such rules to each thread, for example which model reviews which.
- Eta has one captain for all projects. It can never be the executor of a task. Eta bounds coordination between groups to a depth of two and three requests for each root.

A captain that also writes code fills its context with diffs and test output, and the user waits for that work before the captain answers. Three limits of Harness matter here. A run that the request of another thread started may not send requests, because its own request would close with an interim answer. Threads coordinate only inside one project. Tools run without a sandbox ([ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md)), so a role that keeps a shell can change anything.

## Decision

A project can have a captain: one coordinator that plans, delegates and follows the work of that project, and does not write code. The work is recorded as demands, which belong to the project and not to the thread of the captain. How a demand is carried out is a separate choice for each demand.

### The captain

1. A project has at most one captain. The user appoints it by starting a new thread for the role. An existing thread cannot become the captain, because it can hold workers that write, running commands, waits and requests of other work. The first message can reference its conversation instead. The appointment and the restricted thread are one operation with a new RPC name, so a server that does not know captains refuses it and never creates an ordinary thread instead.
2. The captain is a coordinator with its own composer. The user can still write to every other thread, and a project without a captain works as before.
3. The role stays with the thread for its whole life, as the role of a worker does. Only the thread that holds the appointment can start threads, send requests and change demands. When the appointment ends for any reason, the thread keeps the rest of the short tool list, also after it is restored. It never gets the ordinary tools.
4. The user can replace, archive or delete a captain when it has no open run, open request, watch, undelivered outcome or message that no run accepted yet. The write that ends the appointment checks this. The project shows what is open and lets the user cancel, withdraw or discard it. A requested cancellation is not a confirmed stop. Nothing of it moves to the next captain. Archive and deletion end the appointment, and restoring the thread does not bring it back. An agent cannot appoint, replace, archive or complete a captain. The rules that complete threads after inactivity or a merge skip it.
5. The next captain continues from the demands. It does not get the history of the previous one.
6. The loop adds a role note to the instructions of every request of a captain. It is not a message in the history, so a compaction cannot drop it. It states the role and the limits of its tools, and tells the captain to:
   - choose the smallest form of execution under item 24;
   - finish and check one small part before it hands out the rest of unfamiliar or repeated work;
   - put the goal, the limits, the proof that it expects and what the user authorized in every task;
   - stop fixes for review findings after two rounds, or when they go past what the user asked, and then ask the user.

### The standing orders

7. A project has one text of standing orders, of at most 8,000 characters. It holds what the user would otherwise repeat to each thread, such as which model implements and which one reviews. Only the user saves it. An agent can suggest a change in its reply.
8. The captain and the threads that it started get the current text as instructions in every model request, so a compaction cannot drop it. A run keeps the version that it began with. A side chat of such a thread gets the version that the last run of its parent used, so both share the cached prefix. A thread that the user started does not get it, also when the captain writes to it.
9. The text has the rank of project instructions. It does not authorize a merge, a deploy or a publication.

### The tools

10. A captain gets a fixed list of tools:

| Purpose | Tools |
| --- | --- |
| Read and ask | `read`, `search`, `files`, `recall`, `ask`, `exec`, `wait` |
| Threads | `start_thread`, `message_thread`, `cancel_thread_request`, `send_notice`, and `threads`, `thread_status`, `organize_thread` and `group_threads` in a cell |
| Research | `delegate` with a read-only role, `message_worker`, `stop_worker` |
| Waiting | `watch` of the kinds `pullRequest` and `room` |
| Rooms | `post_room` and `room`, as a member of a group with a room |
| Demands | `demands` in a cell, from step 2 |

11. The list has no `exec_command`, `write_stdin`, `apply_patch`, `background_command` or `rename_branch`. `watch` refuses the kind `check`, because that kind runs a command. `delegate` and `message_worker` refuse a worker that can write. A captain without a shell could not integrate the result of such a worker.
12. The list is a limit on execution, not only on what the model sees. It is applied after the scope of the run adds its tools. It holds for direct calls, calls in a cell, worker calls, `api()` and the server operations behind them.
13. Work that changes files goes to a thread. In a Git project `start_thread` of a captain accepts only `checkout: "new"`. A message to an existing thread does not move that thread to another checkout.
14. A side chat of a captain is always `ReadOnly`.
15. The role adds no authority. The scopes of [`run-authority.ts`](../../../packages/agent-loop/src/run-authority.ts) still apply, so a run that another thread requested cannot start threads or change demands. A task that the captain writes is not a message of the user and cannot authorize a merge, a deploy or a publication.

### The demand

16. A demand is a record of the project with a number, a title, a goal, the conditions that end it, the demands that it waits for, and a link to the message of the user that asked for it, when there is one. It is stored beside the project, not in the history of a thread. A deleted or archived source leaves its text intact, and the link grants no access to a history. A demand cannot wait for itself, directly or through others.
17. The captain creates and edits demands with `tools.demands`, at most eight for one message of the user. The user can create, edit, close and reopen them. If the captain finds work that the user did not ask for, it records the demand as not requested and says where it found it. A project holds at most eight of these. Such a demand takes no request until the user accepts it. The acceptance covers the goal and the end conditions that the user saw. If the captain changes either, the demand waits for the user again.
18. `start_thread` and `message_thread` of a captain name an open demand. The transaction that records the request links the recipient by its ID, also before the thread exists, and takes one from the budget. It refuses a recipient that belongs to another demand, without cost. The user can also add a thread to a demand, without a request and without cost. It must be an unarchived coordinator of the project that has no other demand and is not the captain. A thread belongs to one demand for good. Only activity, tokens and pull requests from the link onward count for the demand.
19. The captain never sets the status. The server derives it, in this order. A live thread is a linked thread that exists and is not archived.

| Status | When |
| --- | --- |
| Done or Dropped | It was closed |
| Needs you | The user has not accepted it. Or a live thread has a question for the user, failed or is paused. Or a request failed or lost its recipient, until a later request replaces it or the user dismisses it. Or the server refused a request because the budget of the demand or the limit of item 29 is spent, until the user lifts that limit. The reason is shown |
| Working | A request of the demand is open, or a live thread is `Running`, also when it only waits for a command, a watch or another thread |
| In review | A pull request of a live thread is open |
| Stopped | It has a linked thread, and none of the above |
| Waiting | It has no linked thread, and a demand that it waits for is open |
| Ready | It has no linked thread, and waits for nothing |

20. The order is advice, not a lock. The captain can start a demand that waits for another one, for example on the branch of an open pull request. A closed demand holds nothing back, and one that was dropped is shown as dropped on the demands that waited for it.
21. `tools.demands` returns this status without the part about pull requests, because [ADR-0105](0105-track-pull-requests-beside-the-thread-history.md) keeps their state out of model requests. A captain that depends on a merge starts a `watch` for it. A merge alone neither wakes the captain nor closes a demand.
22. When the user takes over a requested run under ADR-0107 and [ADR-0118](0118-close-a-request-when-its-work-ends.md), the request closes without an answer. The thread stays linked, and the captain can ask it for the result later.
23. The captain or the user closes a demand as `Done` with a short result, or as `Dropped` with a reason. The server refuses the captain while a request of the demand is open, or a live thread has an open run, a question or a wait that will continue it, whatever status the demand shows. Closing changes no thread, branch or pull request.

### The form of execution

24. The captain chooses the smallest form that fits, and can change it later:

| Form | When |
| --- | --- |
| One thread | The default |
| One thread that delegates to its workers | The parts belong to one result and one checkout |
| Several threads | The parts are independent and can be merged separately |
| Several threads with a room | A member needs the findings of another one while both work |

25. A swarm is the last form, not another kind of captain. Its members talk to each other in the room, and the captain need not be a member. The user turns the room on, as ADR-0137 requires. The captain asks for it and says why.
26. A thread that a captain starts joins no group unless the captain names one. Without this rule, every demand would share the group of the captain, and later its room.
27. A run that a captain requested keeps the limits of a requested run. It can delegate to workers, post in its room and send notices, but it cannot start threads. A run that the user starts in the same thread has the usual authority.

### The limits

28. A demand has a budget of 32 requests. A refused or repeated call costs nothing, and a start that fails after it was recorded counts. With the budget spent, the server refuses more requests for that demand. The captain can still read, cancel, send notices and close it. Only the user adds another 32. Closing, reopening and a new captain do not reset it.
29. A captain sends at most 32 requests over all its demands until the user writes to it or answers its question. Today this limit leaves out the run that the user started. For a captain it counts that run too. The limits of eight open requests for each sender and 32 for each project stay.
30. A demand shows the tokens of its linked threads and their workers. Harness does not stop a demand by its tokens.

### What the user sees

31. The captain is one row above the other threads of its project, with the number of demands that need the user. The active threads of its open demands fold under that row in the list of threads. The Inbox, the search and the shelves do not change, and each thread opens as before. The fold changes only what is shown: the saved order, pins and groups stay, and a group and its room stay reachable when all its members are folded. A thread is back in its own place when its demand is closed or the project has no visible captain.
32. The chat of the captain shows its replies to the user. A run that an outcome, a watch or a room woke is folded into one line that opens, as long as it accepted no message and no answer of the user. From such a run the captain reaches the user in three ways: it closes a demand, it reports on one with `tools.demands`, or it asks. The first two appear as a card with its threads and pull requests, and each card is unread until the user sees it. A question, a pause and a failure keep their ordinary alerts. The folded run itself adds no alert and no unread result, and it never clears one that was there before.
33. The panel beside the captain has two tabs. It also opens from the project when there is no captain.
34. **Team** shows the demands as a list or as a graph of the same data, with the filters All and Needs you. The list groups them by status, with those that need the user first. The graph draws what waits for what. A closed demand shrinks to its icon, so a long project stays readable. Selecting a demand marks the path that it waits for and opens a card with its status, the time since its last activity, threads, pull requests, rooms, tokens, remaining requests and a mark when it was not requested. The list is the full alternative to the graph for a keyboard, a screen reader and a narrow window.
35. **Decisions** shows what waits for the user: questions of the captain and of linked threads, demands that were not requested, and suggested project decisions. Its count holds only these. Below them it lists the standing decisions of the project. Suggested and standing decisions need [pull request 596](https://github.com/equipe-tech/harness/pull/596).
36. The user answers a question in the form that the thread uses, from either tab. The captain sees that a question exists, but cannot answer it.
37. Removing a project hides its captain, its demands and its standing orders, and stops new requests. Adding it again brings them back.

### The chief

38. A chief is a personal agent that talks with the user across projects and passes demands to captains. It is not part of the first version and needs its own decision about access between projects.
39. That decision may allow one more level and no other. A run of a captain that the request of the chief started can start threads and send requests, for the one demand of that request and within its budget. Every other request chain stays refused.
40. The current protocol cannot carry this. A request closes with the answer of the first run that leaves no background wait, so the chief would get "I delegated it" as the result. The later decision must bind the request to a demand, make the end of the demand its only outcome, and define failure, takeover and cancellation. It must also keep the authority of one demand apart from other work when several outcomes wake the captain together. It amends at least ADR-0107, ADR-0118 and ADR-0129.

## Invariants

- A thread that is or was a captain cannot edit a file of the project, run a command of its choice or give work to a worker that can write.
- An agent never appoints, replaces or archives a captain, saves standing orders, accepts a demand that was not requested, adds to the budget of a demand, or answers a question for the user.
- A demand, its links and its budget survive a restart, a compaction, a change of captain and the deletion of a linked thread.
- The status of a demand never depends on a claim of a model. The list and the graph never disagree about it.
- A failure, a question, a report, the end of a demand or a reply to the user is never hidden in a folded run, and a folded run never marks anything as read.
- One demand causes at most 32 requests between two additions by the user, and one captain at most 32 between two inputs of the user.

## Rollout

1. The appointment with its controls and the list of what blocks a replacement, the tool list, the role note and the standing orders. Item 26 on groups and the limit of item 29 apply from here. `start_thread` and `message_thread` need no demand yet. The chat, the alerts and the sidebar work as for any thread.
2. Demands with their budget and status, the Team tab as a list, the folded sidebar and the quiet chat. From this step on, a request of a captain needs a demand. A run that receives the outcome of an earlier request without a demand is never folded, also when it receives other outcomes.
3. The graph and the Decisions tab.
4. A form that shows the members of a demand and lets the user create their group and turn on its room in one step.
5. The extra level for the chief, after its own decision.

Try steps 1 and 2 in one project before step 4. Compare how often the user opens a thread only to learn its state, how long a question waits for the user, and the tokens of the captain beside those of its demands. No project has a captain until the user appoints one. This ADR becomes `Accepted` when step 3 lands.

## Alternatives considered

- **Turn an existing thread into the captain.** The server would have to prove that the thread has no writing worker, command, wait, queued input or request left, and the thread could be the one that carries out a demand.
- **Make the captain a role of a room.** A project can have several rooms or none, and a room ends with its group.
- **Let the captain write small changes.** Each small change brings a checkout, tests and a review into its context, and only the instructions would say what is small. The user can write to an ordinary thread for a quick fix.
- **Hold the captain back with instructions only.** A long conversation weakens them, and Harness can enforce the list.
- **Give the captain a shell for reading, such as `gh` and `git diff`.** A shell that can read can also write.
- **Keep demands in the history of the captain.** A new captain would start with nothing, and the panel would have to read a history that grows for the life of the project.
- **Let the captain set the status of a demand.** It goes stale between turns, and the server already knows the state of threads and pull requests.
- **Use issues of GitHub as demands.** A project need not have a repository there, and a demand would need the network and publish private text. A demand can link an issue.
- **Hide the threads of a captain, as T3 Code does.** They are coordinators that the user may write to. The fold keeps them one click away.
- **Leave them loose in the sidebar.** A few demands would push the user's own threads out of view.
- **Show every reply of the captain.** One request would produce a reply for each batch of outcomes, and the one that needs the user would be lost among them.
- **Give the captain a tool for messages to the user, as T3 Code does.** T3 Code has to wake its captain again when it forgets the call. Here a reply to the user is always visible, and the other cases have a demand or a question.
- **Put the standing orders in `AGENTS.md`.** Every thread would get rules for a team that it does not run, and a personal choice of models would enter the repository.
- **Show only a graph.** Most demands wait for nothing, and a list reads faster.
- **Start with the chief.** It needs coordination between projects, and it would have no captain to pass work to.

## Consequences

The user can keep planning with the captain while threads work, because the captain ends its turn after it delegates. A status question needs no report from a thread.

In a Git project, a new thread of the captain costs a worktree, even for a one-line fix.

A captain cannot run tests, read an issue on GitHub or see a diff as Git shows it. It can read files in the worktree of a thread and wait for a pull request. For the rest it asks a thread. If the trial shows that this costs too much, read-only tools for GitHub and Git need their own decision.

A captain has at most eight open requests over all its demands. That bounds how much it can run at once.

The list limits Harness tools. It is not a sandbox. A captain can still cause changes through the threads that it starts, within what the user authorized.

The thread of a captain lives long and compacts often. Demands hold what must survive, and saved decisions stay under [ADR-0093](0093-scope-memory-to-the-project.md).

The user cannot continue a planning conversation as the captain. The first message has to say or reference what was agreed.

The tokens of the captain belong to the project, not to a demand, because one run can handle the outcomes of several demands.

The history of a captain begins with an event that only a build with captains can read. An older build therefore cannot open that thread, run it or continue it after a restart, as with the events of ADR-0107 and ADR-0130. It still lists the thread, and its rules for inactivity can mark it completed, because they do not read the history. That changes only its place in the sidebar. The appointment stays, and the user can reopen the thread after the upgrade. Every other thread works there, without standing orders and demands. The appointment and the demands are still there after the upgrade. The [runbook](../runbooks/roll-back-before-thread-requests.md) gains this boundary with step 1.

The board of pull request 596 draws the plan and the workers of one thread. A demand covers several threads. If both land, the graph uses the layout code of the board, the card of a demand can open the board of a thread, and neither copies the state of the other. Step 3 can start without it, but then the Decisions tab shows no project decisions.

A change of the standing orders costs the captain and each of its threads one request without the cached prefix.

A folded run can hold a finding that the captain wrongly judged unimportant. The line that opens it is the only trace in the chat.

The glossary and the architecture gain the terms and the flows of a step when that step lands.

## References

- [ADR-0101](0101-give-workers-a-role.md), [ADR-0105](0105-track-pull-requests-beside-the-thread-history.md), [ADR-0107](0107-coordinate-independent-threads-through-requests.md), [ADR-0108](0108-complete-and-snooze-threads-without-archiving-them.md), [ADR-0113](0113-limit-thread-coordination-by-rules-instead-of-grants.md), [ADR-0118](0118-close-a-request-when-its-work-ends.md), [ADR-0119](0119-watch-a-pull-request-through-its-record.md), [ADR-0129](0129-wake-the-sender-of-a-thread-request.md), [ADR-0131](0131-ask-beside-a-running-thread-in-a-side-chat.md) and [ADR-0137](0137-share-a-room-between-the-threads-of-a-group.md)
- [`run-authority.ts`](../../../packages/agent-loop/src/run-authority.ts), [`response-tools.ts`](../../../packages/agent-loop/src/response-tools.ts), [`thread-requests.ts`](../../../apps/server/src/thread-requests.ts) and [`saved-projects.ts`](../../../packages/thread-runtime/src/saved-projects.ts)
- T3 Code: [the captain at `4e0c2ac`](https://github.com/pingdotgg/t3code/blob/4e0c2ace3b8a796273adff1ce1528d74b5ee0824/apps/server/src/orchestration-v2/lead.ts) in [pull request 67294](https://github.com/pingdotgg/t3code/pull/67294), [the abandoned attempt](https://github.com/pingdotgg/t3code/pull/68521), [the request for order and a graph](https://github.com/pingdotgg/t3code/issues/68041), and [the standing rules of a fork at `53f46f0`](https://github.com/zqkra/t3code/blob/53f46f054805efaaca88d7023b781946471f6f62/docs/captains.md)
- [The panel with Team and Decisions](https://pbs.twimg.com/media/Ha0ivq4aQAAaLkR?format=jpg&name=large), an image that the user chose as the reference
- Eta at `c1f65bd`: [the captain service](https://github.com/0xfe-project/eta/blob/c1f65bd5b5d28155a70597ea7213da13c66ecfe4/apps/eta/src/captain/service.ts) and [its tasks](https://github.com/0xfe-project/eta/blob/c1f65bd5b5d28155a70597ea7213da13c66ecfe4/docs/architecture/tasks.md)
