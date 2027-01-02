# Harness

Harness is an orchestration tool for coding agents. It runs its own agent loop on models from providers, such as Claude and Codex, and lets agents work as a team on a project.

## Agents and providers

**Provider**:
A source of models that Harness calls through one transport, such as Claude through the Claude Code CLI or Codex through the ChatGPT backend.
_Avoid_: Harness, agent harness, engine

**Model**:
One model that a provider offers, with its own capabilities.
_Avoid_: Engine, LLM

**Agent**:
The Harness agent loop at work on one thread with one model.
_Avoid_: Bot, assistant

**Agent loop**:
The cycle that sends a model request, runs the tool calls in the response, and repeats until the model stops.
_Avoid_: Runtime, harness

**Tool**:
An operation that the agent loop runs for a model, such as reading a file, running a command, or sending a message.
_Avoid_: Function, action, command

**Command session**:
A shell command that a thread can read from or send input to across tool calls and runs.
_Avoid_: Provider session, cell

**Terminal**:
An interactive shell that the user opens in the working directory of a thread, apart from the tools of the agent.
_Avoid_: Console, command session

**Code mode**:
The way a model works through scripts: it sends JavaScript to the `exec` tool, and the script calls other tools.
_Avoid_: Code interpreter, sandbox

**Cell**:
One script run in code mode, which can outlive one model request and continue through `wait`.
_Avoid_: Snippet, job

**Cell checkpoint**:
A point where a read-only script releases its worker so the same run can later continue computing from recorded reads.
_Avoid_: VM snapshot, saved worker

**Cell image**:
An image that a script explicitly outputs to the model as part of an `exec` or `wait` result.
_Avoid_: Input attachment

**Stored cell value**:
A named value that a successful cell leaves for later cells in the same thread.
_Avoid_: Global variable, checkpoint

**Nested tool call**:
A tool call that a cell makes instead of the model.
_Avoid_: Subcall, inner call

**Provider account**:
An account at a provider, such as a ChatGPT account, that is connected to Harness and can serve a run. A provider can have several. The first is the default. A run keeps its account until the account reaches its usage limit, and then moves to another account of the same provider.
_Avoid_: User, login, profile

**Connection**:
A login to an outside service that agent commands use as the user, such as the GitHub CLI login. It is not a provider account and serves no model request.
_Avoid_: Integration, provider account

**Quota window**:
A time period over which a provider account can spend a share of its subscription allowance. The provider reports how much of that allowance is used and when it resets.

**Quota observation**:
A provider's report of usage in one quota window at a point in time.

**Context utilization**:
The estimated share of a model's compaction window that a request built from the current thread history would use. The compaction window is the model's context window capped at 500,000 tokens, and the loop compacts at 80% of it.

**Capability**:
A behavior that a model declares it supports, such as image input, a thinking level, or a speed.
_Avoid_: Feature flag

## Work and conversation

**Project**:
A workspace that Harness manages, rooted at one directory on the machine.
_Avoid_: Repository, workspace

**Project name**:
The label of a project in the sidebar, New chat, and Settings. It defaults to the folder name, and renaming it never moves the folder.
_Avoid_: Folder name, alias

**Project removal**:
Hiding a project and its threads from Harness without changing the folder. Adding the folder again restores both.
_Avoid_: Project deletion

**Project source**:
A way to add a project: create a new folder, clone a GitHub repository, or open a folder on the server machine.
_Avoid_: Import, origin

**Default folder**:
The folder on the server machine where Open folder starts and where a clone goes unless the person picks another destination.
_Avoid_: Workspace root, home folder

**Worktree**:
A separate Git checkout of a project that one or more threads use instead of the main checkout.

**Task worktree**:
The linked worktree of a worker that its coordinator delegated with `isolate`. It belongs to one worker for all its tasks, holds no branch, and Harness removes it on archive or deletion.
_Avoid_: Worktree, which names the checkout of a thread. Sandbox

**Task snapshot**:
The commit of a coordinator's checkout, with uncommitted and untracked files, that the first isolated task of a worker starts from. It is the base of that task.
_Avoid_: Stash, checkpoint

**Task result**:
The commit of a task worktree when its task closed. A result of a worker that did not finish is partial.
_Avoid_: Worker reply, which is the message that returns to the coordinator

**Automatic branch**:
A branch Harness names and creates for a new worktree when the user does not choose a name. The catalog records its owner and initial commit.

**Retired branch**:
A local branch that Harness replaced with a private ref because a pull request or the default branch has its commits. Unarchive can restore it.

**Environment**:
The place where a thread works and its state there: the checkout, its changes, and its pull requests.
_Avoid_: Sandbox, workspace

**Linked pull request**:
A pull request that Harness shows on a thread, because the thread's branch is its head or because a person linked it.

**Pull request status**:
The one condition that Harness names for a pull request, such as a conflict or a failed check. Every view shows the same one.

**Pull request stack**:
A chain of pull requests in which each one targets the branch of the one below it. Each pull request in it is a layer.
_Avoid_: Train, chain

**Review conversation**:
A group of review comments on one place in the diff of a pull request, which a person can resolve.
_Avoid_: Thread, review thread

**Thread lifecycle**:
How a coordinator appears in the sidebar: active, completed, or snoozed. This is separate from its run status, read sequence, and archive time.

**Active thread**:
The default lifecycle of a coordinator. An unarchived active thread belongs in Threads even when no run is in progress.
_Avoid_: Running thread

**Completed thread**:
A coordinator set aside as finished without archiving it or reclaiming its worktree. Reopen or new input returns it to active.
_Avoid_: Done, which is a thread status

**Snoozed thread**:
A coordinator set aside until a deadline, a wake event, or an explicit Wake. Its run can continue. Waking it restores visibility, not execution.
_Avoid_: Paused run

**Automatic completion**:
A server rule that marks an eligible coordinator completed after inactivity or the merge of a manually linked pull request. The rules apply to every project, and a thread can opt out.

**Archived thread**:
A thread that does not run and appears only in Archived in the sidebar. Its history and lifecycle stay intact. A new user message unarchives it.
_Avoid_: Completed thread, deleted thread, settled thread

**Thread deletion**:
The permanent removal of a coordinator, its workers, their histories, and the worktree that no other thread uses.
_Avoid_: Archive, purge

**Worktree reclaim**:
The removal of a worktree after every thread that uses it is archived. Unarchive recreates the checkout even when reclaim removed an unused automatic branch or retired a settled one.
_Avoid_: Worktree cleanup, garbage collection

**Thread**:
The durable conversation and work history of one agent in a project. It is the only record of that conversation.
_Avoid_: Chat, session, conversation

**Thread settings**:
The model, thinking level, and speed saved for a thread. They stay fixed until the run ends or is cancelled.

**Run**:
One pass of the agent loop in a thread, from an input to the model's final response.
_Avoid_: Turn, request

**Run pause**:
A recorded error that stops the agent loop without ending its run. The same run can continue later.
_Avoid_: Cancel, retry

**Continuation**:
An input without content that asks the agent to continue after its run stopped. The model receives a run note instead of a user message.
_Avoid_: Resume, retry, "continue" message

**Pending question**:
A question the agent has asked that has no answer yet. The run stays open while it waits. The user answers a coordinator, and a coordinator answers its worker.
_Avoid_: Approval request, run pause

**Question form**:
The questions of one `ask` call. The user answers or dismisses the whole form with one input, and can skip a single question.
_Avoid_: Survey, questionnaire

**Option preview**:
A drawing of an option inside a question form. The chosen one stays with the answer in the timeline.
_Avoid_: Card, suggestion

**Figure**:
A read-only chart, flow or page inside a reply or an option preview.
_Avoid_: Widget, artifact

**Visual page**:
A figure made of HTML that runs isolated from the app.

**Thread status**:
The thread's current state projected from its history, live run owner, background waits, open thread requests, and read sequence. The states are running, waiting, failed, done, and idle. A thread that a background wait or the outcome of a thread request will wake is running. Waiting means a pending question.

**Background wait**:
Something that will continue a coordinator after its run ended: a background command with completion `resume`, or a watch.
_Avoid_: Pending question, thread wait

**Watch**:
A saved wait for external state that ends once. It runs a check in the checkout, follows a pull request or listens for a room post.
_Avoid_: Background command, monitor

**Inbox**:
The queue of unarchived active coordinators with a pending question, an unseen failure, or an unread result.

**Command palette**:
The dialog that finds threads, projects, commands and settings pages, and opens or runs the chosen one.
_Avoid_: Sidebar search, quick switcher

**Thread alert**:
A notice that a coordinator finished a run, needs an answer, paused, or stopped with a failure. Dismissing the alert does not mark the thread as read.

**Read sequence**:
The highest thread event sequence a client has acknowledged seeing. Only Mark as unread moves it backward, to zero.

**Thread position**:
The saved place of a coordinator in the sidebar, the latest first. Creating, pinning, unpinning, unarchiving, reopening or waking a thread raises it, and a person can place it next to another thread. Its activity does not move it.

**Pinned thread**:
A coordinator that the sidebar lists first in its project, ordered by thread position.
_Avoid_: Favorite, starred thread

**Live run owner**:
A Harness process currently executing a run. A process that retains a paused run is not a live run owner.

**Server**:
The one Harness process per database that owns every run. The browser, desktop app, and CLI are its clients.
_Avoid_: Daemon, backend, host

**Server trace**:
The file of spans and vitals samples that the server appends next to its database, which `harness trace` summarizes.
_Avoid_: Log, telemetry, metrics

**Pairing link**:
A short-lived link that signs one browser or desktop window in to the server. It works once.
_Avoid_: Access token, unlock link, login link

**Thread output**:
The committed thread events and text deltas that the server streams to a client after a sequence. A client follows a thread to receive it.
_Avoid_: Watch, which names the browser's thread view stream. Follow-up, which names an input delivery

**Turn item**:
One entry that a run adds to a thread, such as a message, a tool call, a tool result, or an approval request.
_Avoid_: Event, block, part

**Work block**:
The steps of a run between two messages in the timeline: reasoning, tool calls, retries, compactions, and loaded directory instructions. It folds to a one-line summary when its run moves on.
_Avoid_: Tool log, activity, turn

**Run fold**:
The timeline row that groups the work and intermediate assistant messages of a run that ended successfully, placed before its final answer. It is presentation only: the browser derives it from the server's final answer marker and never writes it to history. It can contain work blocks, each of which covers only the steps between two messages.
_Avoid_: Turn fold, round, work block

**Input attachment**:
An image supplied with a user message. Its name and digest remain in thread history even if a request does not send the bytes.

**Mention**:
A typed reference inside user input, stored as a range over the exact text. The text in the range is the label that the model reads, and the browser shows the range as a chip. Text that only looks like a reference is not a mention, although a written `[[thread:ID]]` or `[[group:ID]]` grants the same access as a mention of that thread or group.
_Avoid_: Tag, marker, token

**Skill**:
A directory with a `SKILL.md` file whose front matter has a `name` and a `description`. A project skill lives in `.agents/skills` under the working directory, and a personal skill lives in `~/.agents/skills` on the server machine. A skill mention tells the model to read that file and follow it. The system prompt of a new thread lists each skill whose front matter omits `disable-model-invocation` or sets it to `false`, so the model can read one without a mention. `disable-model-invocation: true` opts a skill out of that list.
_Avoid_: Command, prompt, recipe

**Personal instructions**:
The `~/.agents/AGENTS.md` file of the server user. Thread creation puts it in the system prompt of every new thread, before the project instructions.

**Directory instructions**:
An `AGENTS.md` file in a directory below the working directory of a thread. The loop sends it to the model after a tool first reads or changes a file under that directory, and again after the file changes or a compaction removes it.
_Avoid_: Subdirectory context, nested prompt

**Attachment withholding**:
A recorded decision to send earlier attachments by name after a provider rejects an image. It does not delete the attachment or affect new uploads.

**Interrupt**:
The default delivery of user input to a running thread. It stops the response at once, and the next model request carries the input. During a compaction, the input waits for the compaction to finish.
_Avoid_: Steer, preempt

**Follow-up**:
A delivery of input that waits until the run would end.
_Avoid_: Queue

**Cancel**:
A request that ends a run and cancels its running tool calls.
_Avoid_: Abort, interrupt, stop

**Retry**:
A new model request that the agent loop sends in a run after a transient provider failure.
_Avoid_: Replay, resend

**Approval request**:
A question from the agent loop that only a user can answer, such as permission to run a tool call.
_Avoid_: Prompt, permission

## Provider sessions

**Provider session**:
A running process or connection at a provider that caches a prefix of one thread's history. The server can discard it at any time.
_Avoid_: Provider thread, native session, conversation

**Retained output**:
The bytes available to Harness before it shortens a tool outcome for a request. A tool can clip its result before this point. A preview links to the retained output by thread and event sequence.
_Avoid_: Full output when the tool already clipped the text

**Run checkpoint**:
A disposable index of event sequences and identifiers that lets a run reconstruct a reduced history after compaction. It contains no message bodies.
_Avoid_: Cell checkpoint, session snapshot

**Compaction**:
An event that replaces older entries in the model context with a compiled summary to fit its size. The thread keeps the older events. The normal trigger is 80% of the compaction window.
_Avoid_: Summarization, truncation

**Search cursor**:
The last event sequence covered by the search index for a thread, tied to a history revision, schema and index format. A later lookup can extend the index after an append.
_Avoid_: Run checkpoint, compaction boundary

**Saved memory**:
Preferences and project decisions the user has saved. A project note takes precedence over a personal preference with the same topic. Enabled projects include approved notes in model requests within a separate size budget.
_Avoid_: Thread history, compaction summary

**Evidence link**:
A project note's reference to a source thread, event sequence and history revision. Each saved decision needs one.
_Avoid_: Permission, snapshot

**History sharing**:
The project's permission for agents to list and search other unarchived coordinator threads. The user chooses eligible sources and grants workers access separately.
_Avoid_: Global history, shared provider session

**Recall**:
A model's request for evidence from stored events by topic, keyword, typed filters or sequence. It reaches events that a compaction removed from the model context.
_Avoid_: Memory, retrieval

## Coordination

**Coordinator**:
An agent that delegates tasks to workers, answers their questions, and continues its run with their replies.
_Avoid_: Orchestrator, parent, lead

**Thread request**:
Work one coordinator asks another coordinator in the same project to do. The request identifies one input and at most one outcome. It stays open while a background wait of its work will continue the recipient. The sender ends its turn, and the outcome wakes it unless the request turned `notify` off. The request does not transfer control of either thread.

**Thread notice**:
A one-way text that one coordinator leaves for others in the same project, such as to hold, reorder or resume heavy work. A working thread reads it at its next step. It wakes no thread, asks for no answer and never authorizes an action that needs approval.
_Avoid_: Notification, which names the `notify` option of a thread request. Message, which names input

**Coordination authority**:
Whether a run may send thread requests and organize threads. A run has it if the user started it with a message, or if all the work that woke it belongs to runs that had it. A run that continues another run has the authority of that run.
_Avoid_: Grant, permission

**Thread group**:
A collection of independent threads in one project. Group membership does not change access to a thread or its lifecycle.

**Room**:
The shared log of one thread group. The user turns it on and off. A thread without a group that opens a team also creates one, and a room with a board stays on until the user deletes the group. Its members are the unarchived coordinators of the group.

**Room post**:
One text in a room, written by a member or the user. A post of a member is never input.

**Room watch**:
A watch that a member starts to wake once for a mention or for any post that it receives. The member listens after its turn ends.

**Room budget**:
The number of times that posts of agents and signals of the board can wake members before the user writes again. The autonomous preset also sets a deadline. A paused room still receives posts.

**Board**:
The shared plan of a group. It lists the tasks, their owners and their results for every member. A group has one.
_Avoid_: Objective, kanban, ticket list

**Board task**:
A piece of shared work on the Board, with an expected result and prerequisites. Creating one is optional. It is not a worker task.
_Avoid_: Task, when a worker task could be meant

**Task owner**:
The member that claimed a board task. It keeps the task across runs, messages and stops until it finishes or gives it up.
_Avoid_: Assignee, attempt

**Stopped task**:
A board task whose owner is not working and has nothing that will wake it.
_Avoid_: Blocked task, which has a reason that its former owner recorded

**Guarantee**:
Criteria that the user asked the result of a team to meet, with one member that checks it and delivers a report. A Board has none by default.
_Avoid_: Goal, captain

**Team stop**:
An action of the user that stops every current member of a group with a Board and withdraws the agents that did not start yet. Each member stays stopped until the user writes to it, continues it or approves its return.
_Avoid_: Pause, which Harness can end by itself, and Stop, which reaches one thread

**Team limit**:
The used share of a quota window at which the members of a group with a Board pause. Only the user sets it. The share covers the whole provider account, not only the team.
_Avoid_: Team budget, and Usage limit, which the provider enforces

**Team confirmation**:
The approval of the user for one change of a group with a Board: adding an existing thread, restoring an archived member or deleting the group. It names the Room and the readers that the user saw, and it is void once they change.
_Avoid_: Approval to start agents, which has a number of starts

**Channel**:
The entry of a group with a Board in the web app, above the threads of its members. It opens the Room or the Board. It is not a participant.
_Avoid_: Group chat, team thread

**Addressed post**:
A post that mentions members. Only they receive it, and every member can look it up.

**Broadcast**:
A post that mentions nobody. Every other member receives it.

**Worker**:
An agent that works on the tasks of one coordinator in its own thread. Its final message is the result of a task.
_Avoid_: Subagent, child

**Side chat**:
A thread that the user opens beside another thread to ask about it while it works. It reads the history of its parent up to a fork point and has its own history, runs and composer. It is not a worker: no agent gives it a task, and its answers do not return to the parent on their own.
_Avoid_: Fork, subthread, aside

**Parent**:
The thread that a side chat was opened from. The catalog stores it as the coordinator of the side chat.
_Avoid_: Main thread, source

**Fork point**:
The last sequence in the history of the parent that a side chat inherits. It never changes.
_Avoid_: Snapshot, cutoff

**Inherited context**:
The part of a model request that Harness projects from the history of the parent through the fork point. No event of the parent is copied.

**Worker role**:
What a worker may do and how it should work, chosen by the `name` of a `delegate` call. `worker`, the default, has the work tools of an ordinary worker. `readonly` can only read, search, find files, and recall. Any other name is an agent definition. A worker keeps the role of its first task.
_Avoid_: Agent type, persona, profile

**Agent definition**:
A Markdown file that names a worker role and holds its instructions. A project definition lives in `.agents/agents` under the working directory of the coordinator, and a personal definition lives in `~/.agents/agents` on the server machine. Its front matter is optional and can set a description, read-only access, and thread settings.
_Avoid_: Subagent, custom agent, skill, which is a `SKILL.md` that a thread reads

**Task**:
A unit of work that a coordinator delegates to one worker. It is open until the worker run ends, is cancelled, or pauses, or until the coordinator stops that worker or its own run stops.
_Avoid_: Job, ticket, dispatch

**Worker call**:
A `delegate` or `message_worker` tool call of a coordinator. It is pending until the worker replies or its task closes.
_Avoid_: Dispatch, invocation

**Worker reply**:
The first pending question or stop of the worker run that took the input of a worker call. It becomes the result of that call.
_Avoid_: Response, which names a model response. Report

**Worker question**:
A pending question of a worker. It reaches the coordinator as a worker reply, and the task stays open.
_Avoid_: Escalation, approval request

**Worker message**:
A text that a coordinator sends to one of its workers. It answers a worker question, or it delegates a new task to a worker that finished or was stopped.
_Avoid_: Mail, steer, follow-up, which names an input delivery

**Worker stop**:
A `stop_worker` call of a coordinator. It closes the open task of one worker and asks the server to cancel its run. The worker may still finish an operation that is already running.
_Avoid_: Kill, cancel, which names Stop by a user

**Withdrawn input**:
A queued input of a worker thread that the server removed before a run accepted it, because no open task holds it. No model request carries its text.
_Avoid_: Cancelled input, which is an input whose run a client cancelled
