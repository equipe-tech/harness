# Architecture

This document describes the components, their responsibilities, and their boundaries.
Accepted [ADRs](adr/README.md) record the decisions behind each boundary. Proposed ADRs describe the target that implementation follows.
The [glossary](../../GLOSSARY.md) defines the domain terms.

## Foundation

| ADR | Decision | Status |
| --- | --- | --- |
| [0001](adr/0001-build-on-effect-and-effect-ui.md) | Effect v4 is the application foundation, and Effect UI renders interfaces | Accepted |
| [0002](adr/0002-use-bun-and-shared-oxlint-presets.md) | Bun is the runtime and toolchain, and shared Oxlint presets define the lint policy | Accepted |
| [0003](adr/0003-run-agents-through-one-local-server.md) | One local server owns execution, and clients call one RPC surface | Accepted |
| [0009](adr/0009-own-the-agent-loop-and-call-providers-as-models.md) | Harness owns the agent loop, and providers only stream model responses | Accepted |
| [0011](adr/0011-keep-one-history-and-cache-provider-sessions.md) | The thread history is the only record, and provider sessions are caches | Accepted |
| [0012](adr/0012-run-the-agent-loop-item-by-item.md) | Tool calls start as their items close, input interrupts the response, and each closed item commits | Accepted |
| [0013](adr/0013-compact-the-history-without-a-model-request.md) | The agent loop compacts before a model request with a compiled summary, and a recall tool reads older events | Accepted |
| [0014](adr/0014-work-through-code-mode.md) | Models work through code mode only, and work tools are callable only inside a cell | Accepted |
| [0015](adr/0015-retire-interrupted-claude-processes-and-accept-late-overage.md) | An interrupt retires the Claude process, and a late overage can allow one more charged call | Accepted |
| [0016](adr/0016-store-chatgpt-credentials-in-the-os-credential-store.md) | The Codex provider owns ChatGPT sign-in and stores its credential in the OS credential store | Accepted |
| [0017](adr/0017-serialize-chatgpt-credential-changes-across-processes.md) | Harness processes serialize ChatGPT credential changes through one lock file | Accepted |
| [0018](adr/0018-bind-each-run-to-its-provider-account.md) | The thread history binds each run to the provider account that served it | Accepted |
| [0019](adr/0019-run-tools-without-approvals-or-a-sandbox.md) | Tools run with the Harness process's permissions, without approvals or an OS sandbox | Accepted |
| [0020](adr/0020-run-cells-in-quickjs-workers.md) | QuickJS runs each cell in a Bun Worker | Accepted |
| [0021](adr/0021-retry-transient-model-request-failures.md) | The agent loop retries a model request that fails for a transient reason | Accepted |
| [0022](adr/0022-share-sqlite-file-locking.md) | A shared package owns SQLite file locking for credentials and threads | Accepted |
| [0023](adr/0023-park-runs-for-user-questions.md) | A user question parks its run and releases execution resources | Accepted |
| [0024](adr/0024-record-event-times-and-run-pauses.md) | Thread history records event times and run pauses | Accepted |
| [0025](adr/0025-project-thread-status-from-history-and-ownership.md) | The list and detail project the same thread status | Accepted |
| [0026](adr/0026-project-meters-from-quota-observations-and-history.md) | The shell projects quota observations and estimates context from history | Accepted |
| [0027](adr/0027-share-thread-settings-updates.md) | The CLI and server share the thread settings update rule | Accepted |
| [0028](adr/0028-store-input-attachments-by-content.md) | The attachment store keeps image bytes outside thread history | Accepted |
| [0029](adr/0029-share-patch-locks-across-processes.md) | Harness processes that share a database take patch locks through the same lock files | Accepted |
| [0030](adr/0030-record-command-session-closure-in-thread-history.md) | The thread history records command session closure, and each run start closes lost sessions | Accepted |
| [0031](adr/0031-delegate-tasks-to-worker-threads-through-thread-history.md) | A coordinator delegates tasks to worker threads, and thread histories hold all task state | Accepted |
| [0033](adr/0033-route-worker-questions-and-messages-through-the-coordinator.md) | A worker question returns to the coordinator, and the coordinator sends messages to its workers | Accepted |
| [0034](adr/0034-choose-worker-thread-settings-per-task.md) | A coordinator chooses the thread settings of each new worker | Accepted |
| [0035](adr/0035-ask-the-user-a-form-of-typed-questions.md) | One `ask` call carries a form of typed questions that one input answers | Accepted |
| [0036](adr/0036-connect-several-accounts-per-provider.md) | Each provider connects several accounts, and a run moves to another account at the usage limit | Accepted |
| [0040](adr/0040-carry-mentions-as-ranges-over-the-input-text.md) | User input carries typed mentions as ranges over its exact text | Accepted |
| [0041](adr/0041-mention-skills-by-name-and-store-the-resolved-path.md) | A skill mention stores the `SKILL.md` path that the server resolves at submission | Accepted |
| [0043](adr/0043-hold-a-sleep-inhibitor-while-executions-run.md) | The server holds a sleep inhibitor while executions run | Accepted |

ADR-0009 and ADR-0011 supersede ADR-0004 and ADR-0008. ADR-0031 supersedes ADR-0006, ADR-0007, and ADR-0010, which superseded ADR-0005. ADR-0033 supersedes items 7 and 11 of ADR-0031. ADR-0034 amends the worker settings rules of ADR-0031 and ADR-0033. ADR-0035 amends the question shape of ADR-0023. ADR-0036 amends the number of ChatGPT credentials in ADR-0016 and the account choice of ADR-0018.

## Target components

```text
browser (Effect UI) ──loopback RPC──┐
                                    ├── server (Bun) ── agent loop ── providers ─┬─ claude -p (Claude subscription)
harness CLI ─────────socket RPC────┘        │              │                    └─ ChatGPT backend (Codex)
                                            │              └── code mode ── tools (files, commands)
                                            ├── SQLite (events, quota, thread catalog)
                                            └── Git and worktrees
```

| Component | Responsibility |
| --- | --- |
| `packages/contracts` | Shared thread identifiers, turn items, thread events, RPC schemas, and the paths of the server state files |
| `apps/server` | Serves the web app and the RPC surface over loopback for the browser and over a private Unix socket for the CLI, reads saved threads, and owns every execution. Holds the ownership lock of its database and publishes the server state files. Authenticates the CLI by its access token and each browser by a signed session from a pairing link. Streams the events and text deltas of a thread to followers. Reconciles delegated tasks from thread histories: creates a worker thread for each new task, submits the input of each worker call, continues a coordinator when a worker replies, and stops workers with their coordinator. Holds a sleep inhibitor while executions run |
| `packages/agent-loop` | Builds model requests from the SQLite event log, runs tool calls as their items close, delivers input, and recovers after restart. Parks a run for a question or for worker calls, and collects each worker reply from the worker's history. Compacts the history before a model request with a compiled summary. Retries a model request that fails for a transient reason |
| Code mode | Runs each `exec` cell in a QuickJS worker. The agent loop owns the cell across requests and dispatches nested calls through the same tool pipeline |
| `packages/tools` | File and command operations that run without approvals or an OS sandbox. `read`, `search`, and `files` share the run lock. `apply_patch`, `exec_command`, and nonempty `write_stdin` calls take it exclusively. Empty polls take no lock. `recall` reads the stored events of the calling thread and takes no lock. A file mutation service coordinates patches across threads and across Harness processes. `CommandSessions` owns thread-scoped processes across runs and records their opening and closure in the thread history. Orchestration tools are a later step |
| Providers (`packages/provider-claude`, `packages/provider-codex`) | Declare model capabilities and stream closed items, request usage, and quota observations. Claude parks at most one CLI process per thread and up to four in total. Codex uses ChatGPT sign-in and streams Responses over HTTP. Each provider lists its connected accounts |
| `packages/sqlite-file-lock` | Owns SQLite file locking across processes. Defines no application tables |
| `packages/thread-runtime` | Shares the thread catalog, thread archives, thread settings update rule, execution layers, per-thread lock identity, and patch lock directory. Reports each committed event and text delta of a run to one observer. Closes lost command sessions before each run |
| `apps/web` | Renders projects, activity, the live timeline, and Settings. Submits input to an existing thread through Effect UI. Keeps interface preferences in browser storage |
| `apps/cli` | Sends each request to the local server and renders the thread output that it follows. `harness server` starts the server in the foreground, and `harness open` opens a pairing link in the browser |

The remaining package names are decided when each component lands.

## Flows

### ChatGPT sign-in

The developer sign-in script checks the OS credential store before starting browser or device authorization. The Codex auth service exchanges the authorization code and saves the credential. The store keeps one credential per ChatGPT account and an ordered account list, and the first account is the default. When the Codex provider needs access, the auth service refreshes an expiring token and saves the replacement. Each store check, save, refresh, and sign-out runs inside a SQLite file lock that every Harness process shares, so a sign-out or a new sign-in cannot interleave with a refresh in another process. If the write fails, the auth layer keeps the replacement in memory and retries the write on the next access request. A rejected refresh removes the saved credential only if the store still has the rejected refresh token. The agent loop and thread database do not access the sign-in.

### The local server

`harness server` and `bun run dev` start the same server. The server takes an exclusive SQLite lock on `threads.sqlite.server-owner`, next to the canonical database path. A second server for the same database fails and names the first. The operating system releases the lock when the process ends, including after a crash.

The server writes a new access token for the CLI to `threads.sqlite.access-token` and then its process ID, URL, and socket path to `threads.sqlite.server.json`. The socket sits in a new directory under the temporary directory, which only the user can enter, and serves the same handlers as the loopback listener. Only the user can read both files. The server removes both files when it stops. It keeps the session key in `threads.sqlite.session-key`, which only the user can read. The server creates the key once, reuses it on every start, and never removes it. It reads the key with the same private-file rules as the CLI. When the database directory is private, the server replaces a key file that is a link, belongs to another user, or is readable by another user. Otherwise it refuses to start. The server prints its URL and a pairing link. `harness open` asks the running server for a new link through the socket. Only the server reads the session key, and only the server process that minted a pairing code redeems it. A client treats a state file whose process no longer runs as no server. The CLI refuses a state file or token file that is a link, that another user owns, or that another user can read or change. It also refuses a URL outside `127.0.0.1`, and a socket directory that another user can enter. The CLI sends every request through the socket, so no other process can receive a request after the server stops. See [ADR-0003](adr/0003-run-agents-through-one-local-server.md).

The server takes a per-thread file lock for each execution. The lock file sits next to the canonical database path, so a symlinked database shares the same lock. Harness leaves the file in place after release so later processes always lock the same file.

The server takes patch locks through lock files in `patch-locks`, next to the canonical database path. A patch waits up to 30 seconds for a patch in another process that shares a path or file identity, then fails. See [ADR-0029](adr/0029-share-patch-locks-across-processes.md).

### Keeping the machine awake

`ThreadExecution` counts the executions that run inside `trackThreadRun` and exposes `working`, which is true while the count is above zero. A pending user question, the hold after a provider failure, and command sessions that outlive a run do not count. When `working` turns true, `harness server` starts `caffeinate -i -w <pid>` on macOS or `systemd-inhibit --what=sleep` around `tail --pid=<pid>` on Linux. It stops the process 60 seconds after `working` turns false, and a run that starts inside that grace keeps the same process. The process exits on its own when the server dies. On Linux, the lock also refuses a Sleep request that does not override inhibitors until the hold ends. A failed or exited inhibitor logs a warning and restarts with a backoff from 5 seconds up to 10 minutes. The preview server holds nothing. See [ADR-0043](adr/0043-hold-a-sleep-inhibitor-while-executions-run.md).

### A terminal run

The CLI runs no agent work. It reads the server state files, sends requests over HTTP through the socket of the server, and follows the thread over a WebSocket on the same socket. Without a server, the CLI fails and names `harness server`.

1. For a new thread, the CLI checks the model flags against `GetNewChat`, adds its working directory as a project, and calls `CreateThread`. For a saved thread, it calls `UpdateThreadSettings` with only the settings that a flag names, and then `SubmitThreadInput`.
2. The CLI uploads each `--attach` file through `UploadAttachment` before it saves a setting or sends the input. It refuses attachments for a pending question before it uploads any bytes.
3. The CLI calls `FollowThread` with the last sequence that it knows. Without a prompt and without `--attach`, the CLI sends no input, and the call continues an open run or pending input. With `--attach` and no prompt, the CLI sends the images with blank text.
4. `FollowThread` sends the committed events after that sequence and the text deltas of the running response. A follower that joins during a response first receives the streamed text that no event commits yet. The stream ends when no execution owns the thread and its run waits for no worker. A pending question ends the stream.
5. The CLI renders assistant text to stdout and committed timeline events to stderr. When stdout is not a terminal, the CLI writes only committed assistant text items, in commit order, and never writes text deltas or line breaks of its own. When stdout is a terminal, the CLI streams text deltas, renders the committed text of a response that streamed none, and ends an open text line before each status line. If a retry or cancel discards streamed, uncommitted text, the CLI states the discard on stderr before the retry or cancellation status. When the stream ends, the CLI prints the resume command and usage to stderr.
6. The first Ctrl-C asks the server to cancel the run. The CLI calls `CancelThreadInput` when it sent input, including images without a prompt, and `CancelThreadRun` when it only follows the thread. `CancelThreadInput` cancels the run that accepted the input or that the input answered. An input that waits behind an open run joins that run first, so the cancellation ends that run and its delegated tasks. When it sent no input, the CLI waits for the first event of a run before it sends `CancelThreadRun`. The second Ctrl-C exits the CLI at once. A run that the server could not cancel continues on the server.

The server orders the stream. Each execution reports its committed events and text deltas to one observer, in commit order. A follower takes observed output from a queue and reads saved history only when it joins, when the ownership of the thread changes, and when it sees a gap. After each read, it drains the queue before it emits the saved events of a response that still has queued text. A committed text therefore never precedes its own deltas.

### A browser run

1. The browser uploads each image through `UploadAttachment` as soon as the user adds it with the + button, a paste, or a drop over the chat area. It sends input for a saved thread after every upload finishes. Input needs text or at least one image. The browser sends the exact text it holds. A retry reuses the input ID of the last send only when the text, attachment IDs, and mentions are the same.
2. The server rejects an unknown thread or returns a saved receipt before it takes the shared thread lock. It then loads the thread's saved settings.
3. The server acknowledges the request after the loop commits input to SQLite. Repeating the same input ID, text, attachment IDs, and mentions returns the same receipt.
4. The server owns the run independently of the HTTP request and of WebSocket subscriptions. Closing or reloading the page, or exiting the CLI, does not stop or restart it.
5. Stop names the open run that the browser shows. The server cancels that run only if it is still open, so a delayed Stop never ends a later run.
6. The server cancels its own run or a run held after a provider failure through the owning loop. Without an owner, the server takes the thread lock and records the cancellation from saved history, without a provider or the working directory. A client receives `Busy` while another execution owns the thread.

The server keeps one `FileMutationLocks` and one `CommandSessions` for all runs. A command session started in one run stays available to the next run in the same thread until the server exits.

The thread history records each command session that outlives its tool call and each collected exit. Before a run starts, the server closes every open session that its process no longer holds. The next model request carries a run note for each such session, so the model does not use a stale session ID. The cancellation note names the sessions that a cancelled run opened and left running, because the model never received the result of the cell that opened them. A crash records nothing, and the next run start records the closure. See [ADR-0030](adr/0030-record-command-session-closure-in-thread-history.md).

If a provider failure leaves a run open, the server keeps its runtime, cells, and thread lock for up to five minutes. The next input in that thread resumes the same run and collects its retained cells. When the hold ends, the server closes the runtime and releases the lock.

One projection supplies thread status to the sidebar and thread detail. A pending question takes precedence over a live run owner. An open run with no live owner is failed, even if the process exited without recording a pause. A run with a pending worker call is the exception and shows as running. A failed end stays failed until the loop accepts later input. A successful run end above the catalog's read sequence is done. Queued input and cancellation do not count as a successful end.

The server publishes live execution with a separate SQLite activity file for the thread. The server can retain the run lock after failure without publishing activity. A status reader never attempts to acquire the run lock. The browser acknowledges the sequence of the selected thread through `MarkThreadRead`. The CLI acknowledges the run end or cancellation that it prints, also through `MarkThreadRead`. See [ADR-0025](adr/0025-project-thread-status-from-history-and-ownership.md).

Retrying a saved input ID returns its receipt even while another run owns the thread. Reusing a saved input ID with different text fails.

If the server exits, a later explicit run can recover the thread. No background recovery starts when a browser watches a thread. [Delegation](#delegation) is the exception.

The thread store records the Effect clock's epoch milliseconds on each event append. Events saved before this field had no recorded time and read as `null`. The thread store and catalog check their schemas without taking a write lock. If a schema is behind, its owner checks again and migrates it in one SQLite write transaction.

### A thread settings change

`UpdateThreadSettings` holds the per-thread lock when changing settings. It refuses a thread whose working directory is missing. The thread catalog checks the saved settings and run history in the write transaction. A running, waiting, or paused run keeps its settings. An RPC that repeats the saved selection succeeds without taking the lock or writing. The RPC changes only the settings that the request names. It reads the other settings under the lock, so a change from another client stays. The next run loads the saved settings. The web thread menu sends one change at a time per thread. It patches the thread and its sidebar row at once and keeps the patch until the thread stream sends the saved thread. A failed change drops its patch, and the composer shows the failure of the latest change. The composer sends no reply while a change is saved. The menu sends only the settings that a pick changes. See [ADR-0027](adr/0027-share-thread-settings-updates.md).

`GetThread` and the `Detail` frames of `WatchThread` report the saved settings exposed by the RPC. `GetNewChat` already reports the model choices and each model's thinking levels and speeds. Those choices are the same for new and existing threads.

### A thread archive

`ArchiveThread` archives a coordinator with all of its workers and refuses a worker thread. The catalog records the archive time under the per-thread lock and refuses an open run in any of those threads. The server then closes their command sessions. Client input to an archived coordinator unarchives it before the server submits the input. A retry of accepted input returns its saved receipt without unarchive.

The server removes the worktree of the thread when every thread that uses it is archived. It removes only a linked worktree under the worktree root of the project that has no tracked change, no untracked file, and no commit outside a branch, remote branch, or tag. The real path must match the path under the real worktree root. One server lock serializes removal, restore, deletion, and thread creation on a worktree, and a reclaimed path stays reserved for its thread. Ignored files do not hold the worktree. The catalog records the branch and commit before `git worktree remove`, and the branch stays. The response reports whether the worktree was removed or kept, and why. At startup, the server retries the removal for each worktree whose threads are all archived.

`UnarchiveThread` recreates a removed worktree from its record before it clears the archive time. The sidebar lists archived threads only in its Archived view. The Thread options menu in the title bar and a hover action on each sidebar row archive or unarchive a thread. The sidebar action keeps the current selection and opens the thread only when the server refuses the change. An archived thread keeps its composer above a notice that a message unarchives it. See [ADR-0037](adr/0037-archive-threads-and-reclaim-their-worktrees.md).

### A thread deletion

The Thread options menu offers Delete. The browser reads `GetThreadDeletion` and shows a confirmation dialog that names the workers and the worktree changes that the deletion discards. `DeleteThread` sends that report back. The server refuses with `DeletionChanged` when the report no longer matches. Otherwise it removes the coordinator, its workers, and their histories in one catalog transaction under the per-thread lock, refuses an open run, and saves a pending discard of the worktree. The server then closes their command sessions and removes the worktree within the confirmed losses when no other thread uses it. Startup finishes a pending discard that a stop interrupted. The branch stays. See [ADR-0038](adr/0038-delete-threads-permanently.md).

### Settings

The Settings button at the foot of the sidebar replaces the sidebar with the Settings menu and the thread sheet with the chosen area. The menu groups Appearance and Notifications under You, Providers, Default models, and Connections under Agents, and Threads and Usage under Workspace. Opening a thread, starting a chat, or opening search closes Settings.

Appearance chooses the System, Light, or Dark theme and the New chat background: an image, an effect, its framing, and six levels. Notifications enables system notifications and a completion sound for a coordinator that finishes, fails, or waits for an answer after the page loads. Preview never announces a thread. Providers lists the connected accounts of each provider with their quota windows, and Usage shows every window of each account, both from `GetProviderUsage`. Outside preview, Providers also adds an account, makes an account the default, and signs an account out. Default models chooses the model, thinking level, and speed that New chat starts with, and the models and order of the model picker. New chat and the thread model menu list only the picker models. A picker without a listed model shows every model. Connections shows the active GitHub CLI login on `github.com` from `gh auth status`, because agent commands run `gh` as the user. Outside preview, it starts `gh auth login --web` for a missing or expired login and streams the device code and the sign-in page to the dialog. Closing the dialog stops the `gh` process. Threads lists archived coordinators and unarchives or deletes them through the thread archive and deletion flows. The browser keeps the theme, background, notification, sound, and model preferences in its storage. It scales a chosen background image to at most 2560 pixels on its longest edge, stores it as JPEG, and shows it through an object URL, so the server policy allows `blob:` images and no remote image. See [ADR-0039](adr/0039-keep-interface-preferences-in-the-browser.md).

### Input attachments

The server keeps a private attachment store next to the thread database. The store publishes bytes by SHA-256 and registers an attachment ID derived from the name and digest. The thread history carries metadata, not bytes. The workspace reader serves `GetThreadAttachment` through its read-only database connection. It checks that the requested thread references an attachment, then verifies the stored bytes against the digest before it returns them. It refuses the store when the store directory is a link or belongs to another user, or when another user can replace a directory above it. The read never migrates the database or repairs the store, so the read-only preview serves sample images too. The browser shows the images of a user message as a strip above its bubble and keeps each fetched image for the rest of the session. One projection selects inline images for the providers and context estimate. When a provider rejects an image before output, the loop records a withholding mark and repeats the request once. Later requests name the withheld files without reading them. See [ADR-0028](adr/0028-store-input-attachments-by-content.md).

### Mentions

User input can carry mentions, typed ranges over its exact text. The loop checks the ranges and their targets against the submitted text and attachments before it appends `InputQueued`, and `CreateThread` runs the same check before it creates a thread. An image mention names an attachment of the same input, and its text is the attachment name. A file mention names a relative path with no `..` segment, and its text is `@` plus the path. The check is lexical: the server never opens the file, resolves no symlink, and grants no access. A worker mention names a worker thread, and its text is `@` and a name on one line. The loop accepts it only when the history of the addressed thread has a `TaskDelegated` event for that worker, finished workers included. `CreateThread` rejects every worker mention, because a new thread has no workers. A skill mention arrives as a name and a source, and its text is `/` plus the name. The server resolves it to the absolute `SKILL.md` path of a project skill under the working directory, or of a personal skill under `~/.agents/skills`, and stores that path in the event. For a new thread that switches a branch or creates a worktree, it resolves against the committed branch or base before it changes the checkout, and it passes the resolved mentions to the first input. A retry compares the submitted name and source, so it succeeds after the skill disappears. An answer to a pending question rejects mentions. The history, the model message, and the timeline keep the ranges beside the text. Titles and the CLI read the plain text. One mention-note projection appends a note after the text of each user message for each mentioned worker, with the worker thread ID that `message_worker` takes, and for each mentioned skill, with the stored path that the model reads, so repeated mentions of one worker or one skill add one note. It runs wherever the image projection runs: the sent request, the measured request, the context estimate and its candidate cuts, and the workspace context meter, so providers receive the text with its notes. The recall text of an input and its compaction summary excerpt carry the same notes, and the summary clips the user text before it appends them. A note never enters the stored text or the timeline, and it delivers nothing to the worker. Both browser composers edit the message as text and ranges in a field that treats each chip as one piece. One pure edit function owns every change to the text and its ranges, so a range never splits or drifts. An image pasted or dropped into the text adds its thumbnail and a chip where it lands, and removing either removes the other. An image added with the + button gets only a thumbnail. The browser sends each chip as an image mention of its uploaded attachment. The browser draws each range of a sent message as a chip. A `/` at the start of the text or after whitespace opens a drawer of commands inside the composer. The browser derives the open trigger from the text and the caret, filters the rows as the person types, and hides a command that the thread cannot run. A command runs at once and removes its typed text in one undoable edit. The commands switch the model, stop the run, archive the thread, or start a new chat, and New chat offers only the model command. An `@` opens the same drawer with the files that `SearchFiles` finds for the thread or for the project and checkout of a new chat. The browser searches as the person types and shows only the answer to the latest query. A picked file becomes a chip whose text is `@` plus the path, and the browser sends it as a file mention. In a thread, the same drawer also lists the workers of that thread under Agents, with the provider and the status of each. A picked worker becomes a chip whose text is `@` plus the worker title, and the browser sends it as a worker mention. New chat lists no workers. In both composers, the `/` drawer lists the skills that `ListSkills` returns for the same scope under Skills, after Commands, with the source of each. The browser loads them once per scope and refreshes them while the drawer stays open. A picked skill becomes a chip whose text is `/` plus the name, and the browser sends it as a skill mention with the name and the source, never a path. See [ADR-0040](adr/0040-carry-mentions-as-ranges-over-the-input-text.md).

The server lists what the composer can mention for a scope: a saved thread, or the project and checkout of a new chat. It selects the checkout itself and never accepts a directory from the client. A thread scope uses the working directory of the thread, and a thread in a worktree must still own a linked worktree of its project. A new chat scope uses the project, or the existing worktree that `CreateThread` would select, and it creates or switches nothing. `SearchFiles` lists the file paths under that directory with the ripgrep search and ranking of the `files` tool, which respect ignore rules. A worktree search holds the worktree reclaim lock. When the new chat would switch to another branch or start a worktree from a base branch, `SearchFiles` ranks the files that Git tracks on that branch instead. It returns at most 50 paths and runs at most two searches at once. `ListSkills` lists the project skills of that directory and the personal skills of the server user. For a new chat on another branch or a new worktree, it reads the project skills committed on that branch or base with Git. The preview serves sample paths and skills. See [ADR-0041](adr/0041-mention-skills-by-name-and-store-the-resolved-path.md).

### Provider meters

The providers validate and normalize quota reports independently of model token usage. They include an account key when they know it. The agent loop passes observations to a quota ledger in the thread database without interpreting the keys. Quota does not enter the event history. The ledger keeps the newest observation per quota window and provider account.

`GetThread` and the `Detail` frames of `WatchThread` report the most-used unexpired window for the thread's provider account, with the time the provider observed it. `GetNewChat` and threads without an account binding use the provider's current account, or its anonymous slot if the provider does not report account identity. The thread detail also uses the compaction estimate to report context utilization after the first completed response.

`GetProviderUsage` lists each connected account with every unexpired quota window in the ledger, in window order. A Claude provider that lists no account adds its anonymous slot when the slot holds a window. An account without an observation has no windows. See [ADR-0026](adr/0026-project-meters-from-quota-observations-and-history.md).

### Provider accounts

Each provider exposes an account control next to its account list. The server routes `AddAccount`, `MakeDefaultAccount`, and `SignOutAccount` to the control of the named provider. A preview server rejects them as read-only.

`AddAccount` is a stream on the live socket. It sends a `Prompted` element with the sign-in page, then a `SignedIn` element with the new account. When the browser closes the sign-in dialog, the stream ends and the provider stops the sign-in.

- Codex runs the browser sign-in of its auth service. Make default and sign out change the ordered list in the OS credential store.
- Claude runs `claude auth login` with a new configuration directory under `~/.harness/claude-accounts`. A failed or cancelled sign-in removes that directory. A duplicate account keeps the older directory.
- Claude keeps the default account key in `.default` in that root and lists that account first. Sign out runs `claude auth logout` for the directory of the account and removes an added directory.

### A user question

When the model calls `ask`, the agent loop records the question form after the response and its other tools finish. A form holds up to four questions. Each question is a single choice, multiple choice, yes or no, short text, or long text. The run stays open, but the loop releases its cells and provider session. The server releases the thread lock. The web replaces the composer with the form and keeps the Stop run control beside it. A form with more than one question shows one tab for each question.

The next input answers the question. The web sends a typed reply with the input, and the loop rejects a reply that does not fit the pending form. The CLI sends free text. The loop records the answer and the tool result together, and the timeline shows the answer under its questions. See [ADR-0035](adr/0035-ask-the-user-a-form-of-typed-questions.md). The next model request continues the same run with that tool result. Compaction only runs when the loop prepares a model request, so it never sees a pending question. For Claude, a new CLI process imports the call and its result from thread history. See [ADR-0023](adr/0023-park-runs-for-user-questions.md).

The question of a worker goes to its coordinator instead of the user. See [Delegation](#delegation).

### A run

The loop exposes `submit`, `run`, and `cancel`. `submit` commits input before returning. `run` owns execution for one thread, recovers unresolved tool calls, and processes queued input. If the provider reports a billing restriction or an account change, `run` commits `RunEnded` with the failure reason and recorded message before returning the error. An account change also commits `ProviderAccountChanged` first. `cancel` commits `RunCancelled` before signaling live work to stop, then waits for the run to settle. The SQLite event log is its only durable state. Text deltas go to a PubSub and never enter the log.

The loop carries the configured thinking level and speed from `ModelSettings` into each model request. `modelRouterLayer` builds one index from the providers' static model catalogs. Each model declares its thinking levels and speeds, including standard speed. A retired model stays in the catalog so that a saved thread can still run on it. New chats, settings changes, and the model menu offer only the models that are not retired. The router selects the provider by model ID and rejects unknown IDs, unsupported thinking levels, and unsupported speeds before dispatch. The loop consumes the same `ModelProvider` stream for all models.

Each request carries the provider account bound to its run. On the first request of a run, the loop chooses a connected account of the model's provider and commits `ProviderAccountBound` before it sends the request. It takes the account that the input requires, then the account of the thread settings, then the provider order. It skips an account whose quota ledger holds an unexpired window at 100 percent, unless every account has one. Later requests of the run, including those after a restart, carry the latest bound account. If that account is no longer connected, the provider fails with `AccountChanged` before it sends a request. Only input queued after `ProviderAccountChanged` starts a new run. That run carries the input queued before the change. See [ADR-0036](adr/0036-connect-several-accounts-per-provider.md).

When a response fails with `UsageLimitReached`, the loop commits `ProviderAccountBound` with the next connected account of the same provider and `fallbackFrom` set to the account that failed. It then sends a new model request from the committed history, as a retry does. A run tries each account at most once. When no account remains, the run pauses with the original failure.

The tool pipeline uses each tool's argument schema to describe the tool and validate incoming arguments. The loop supplies the thread's working directory and the call identity. Tools declare a shared, exclusive, or no run lock. The direct response runner caps text output at 50 KiB and saves the full output in a private directory for the thread. A caller can omit this projection to retain the complete result. `read` caps its own output and gives the next line offset instead of spilling. `search` and `files` use a bundled ripgrep binary for fresh content search and file discovery. They report how many results they omit and close the subprocess when the call is interrupted.

Before each model request, the loop estimates the model context from the last usage that the same model reported. It adds later entries at the characters per token that this usage implies. At 80% of the model's context window, it appends a `HistoryCompacted` event when a cut reduces the context. The event holds a summary compiled from stored events and the sequence of the first entry that stays. `read` and `apply_patch` declare the files of a call, and the summary lists the latest read and change of each file. A model request then carries the summary, each response whose cell result the model has not collected, the input that the compacting run accepted, and the entries from that sequence. A provider failure with the reason `ContextOverflow` before any output forces one compaction and one repeat of the request. Without a reducing cut, the run fails. Each excerpt in the summary names the sequence of its source event, and the `recall` tool returns that event or searches the thread by keyword. [ADR-0013](adr/0013-compact-the-history-without-a-model-request.md) describes the cut and the summary.

When a model request fails for a transient reason, the loop commits `ResponseRetryScheduled`, waits, and sends a new model request from the committed history. The closed items and the tool results of the failed response stay, and no tool call runs again. The loop makes at most three retries between two ended responses. A cancel ends the wait and the run, and interrupt input ends the wait. Every other failure ends `run` with the error. The run then stays open, except after `BillingRestricted` and `AccountChanged`, which end it. The count and the wait do not survive a restart. [ADR-0021](adr/0021-retry-transient-model-request-failures.md) lists the retried reasons and the waits.

Code mode exposes `exec` and `wait` instead of the work tools. `exec` accepts free-form JavaScript on Codex and a JSON `code` field on Claude. Only printed output, the last expression, and cell status enter model history. The timeline retains each nested call's cell ID and script line. Interrupt input yields a cell. A nested command launch or write that has not started never starts, and a running command returns its session to the cell. Other nested tools continue. A retry keeps the run's cells and tool lock. A provider failure that leaves the run open preserves them for the next `run` call. Cancel and run end release every cell worker slot before the run closes. A cancel first lets in-flight nested calls settle, so a launched command returns its session instead of being killed. [ADR-0020](adr/0020-run-cells-in-quickjs-workers.md) bounds how long the host waits for worker exit. Restart records unmatched cell starts as interrupted without replaying them.

The Codex provider translates the requested speed to its backend request. It puts the system prompt first, replays committed history on each request, and uses a stable prompt cache key per thread. It passes tool calls to the loop as each SSE output item closes. An interrupt aborts the HTTP request. After HTTP 401, the provider waits for credential recovery before retrying once on the same account. An interrupt stops the wait without stopping a refresh in progress in the auth layer. There is no process or held tool exchange.

The Claude provider reuses a CLI process only when the request extends the acknowledged history and matches the process launch settings. The agent loop receives each closed tool call and supplies committed results in the next request. On reuse, the provider checks for reported billing restrictions before matching those results to the CLI's in-band MCP requests. The CLI can report a charge after the reply has started another model call. [ADR-0015](adr/0015-retire-interrupted-claude-processes-and-accept-late-overage.md) describes this window. The provider reports a content block as a closed item only after a later block starts or the `message_delta` carries the stop reason. When the API stream is cut, the CLI closes the message without a stop reason and starts its own continuation. The provider then fails the request with `TransportFailed` and drops the unconfirmed blocks, so the agent loop retries without the cut text. The provider also retires the process on such a failure, interrupt, eviction, or one hour of inactivity while parked. A replacement imports the committed history.

Structured import omits assistant frames with only thinking or blank text, regardless of the replay model. If new user input follows an omitted frame, the provider holds the earlier prompt and sends the new input live. The Claude provider sends a live user continuation after a retained assistant tail and uses the same continuation to separate consecutive retained assistant frames. The continuation belongs to the provider request, not the thread history.

When the Claude provider imports the committed history, it requests a prompt cache breakpoint on the last eligible block of the held frames. Thinking and blank text blocks are not eligible, and the import sends no marker when no held frame has an eligible block. The marker uses the TTL that the provider sets for the CLI: one hour, or five minutes when the environment selects it. A later import reads that prefix from the cache only when it repeats the same prefix and the cache entry has not expired. The CLI adds account and date context to the first live prompt of each process, so a later import never matches the cache entries of live requests.

The API accepts up to four prompt cache markers. In the loopback probe with `tengu_basalt_spur` enabled, Claude Code 2.1.337 first sent five markers. After two HTTP 400 responses, the CLI dropped its extra marker and completed the request with the provider's held-history marker intact. The CLI recovered without a retry from the agent loop.

The target flow adds the server and compaction:

1. A client sends a command, such as a user message for a thread.
2. The server commits the input to the thread history.
3. The server starts the agent loop for the thread.
4. The loop sends a model request built from the thread history after its latest compaction. The provider reuses a provider session only when it holds a prefix of that history.
5. A tool call from the model starts when its item closes in the stream. A nested call starts when its code mode cell makes it. Both use the same tool pipeline, which validates arguments, takes the run lock for operations that need it, and commits the start before execution.
6. The server commits each closed item before its effect and publishes it in sequence order. Streaming deltas are published but not stored.
7. Input during the run arrives as an interrupt, a follow-up, or a cancel. An interrupt stops the response, and the next model request carries the input. During a compaction, the input waits for the compaction to finish.
8. The loop compacts the history before a model request, when the context reaches its trigger or the provider reported a context overflow.
9. The run ends when the model stops without tool calls and no input waits.

### Delegation

[ADR-0031](adr/0031-delegate-tasks-to-worker-threads-through-thread-history.md) defines delegation. [ADR-0033](adr/0033-route-worker-questions-and-messages-through-the-coordinator.md) routes worker questions and messages through the coordinator. [ADR-0034](adr/0034-choose-worker-thread-settings-per-task.md) lets the coordinator choose the thread settings of a worker. Only the server offers both tools.

1. The model of a coordinator calls `delegate` with a task as text, or `message_worker` with a worker thread ID and a text. `delegate` also takes an optional model, thinking level, and speed, and each omitted value takes the value of the coordinator. A value that the model catalog does not accept gets a tool error. Both are worker calls. One response can make up to eight worker calls.
2. When the response ends, the loop commits one event for each worker call in the same transaction as the response end. `TaskDelegated` names a new worker thread ID and the thread settings of the worker. `WorkerMessaged` names a worker that has an open task. A message for a worker without an open task commits `TaskDelegated` with the existing worker thread ID and its settings. Each event carries the provider account of the run. The run parks as it does for a user question.
3. The server creates the worker thread of a new task in the thread catalog with the working directory and system prompt of the coordinator and the thread settings of the task. An existing worker keeps its thread settings. It submits the text of each worker call as input with an input ID derived from the tool call ID. A worker with a pending question of the same task takes the input as its answer. Any other worker starts a new run. The input carries the provider account of the call only when the saved worker model has the provider of the saved coordinator model. The loop commits the acceptance of the input and the binding to that account in one transaction. A worker receives neither `delegate` nor `message_worker`.
4. A worker replies when the run that took the input asks a question, ends, is cancelled, or pauses. The first of these events is the reply. A question that already has a result is not a reply. The server then continues the coordinator.
5. Before the coordinator's loop continues the run, it reads each worker's history. For a question, it commits `TaskAsked` and the tool result in one transaction, and the task stays open. For any other reply, it commits `TaskFinished` and the tool result in one transaction. An ended run gives its last assistant text, and every other stop gives a failure. Each result names the worker thread ID.
6. The run continues when no worker call and no question is pending. The model receives each reply as the result of its worker call. It answers a worker question with `message_worker`, or it first asks the user with its own `ask`.

Stop on a coordinator commits `TaskFinished` for every open task and a cancelled result for every pending worker call. The server commits it under the permit that serializes deliveries, so no delivery starts for a closed call. A run that ends commits `TaskFinished` for every task whose worker still waits for an answer. The server then stops the worker of each of those tasks. A worker takes work only from the open task of its coordinator. The server cancels an open worker run that took no input of that task. An input that no run accepted and that no open task holds is withdrawn with `InputWithdrawn`, so no run accepts it and no model request carries its text. The server applies the same rule before it delivers a worker call. Input for a coordinator with a pending worker call waits until the worker replies.

A coordinator with a pending worker call shows as running, although no process owns its run. The timeline of the coordinator shows each pending worker call as a started call. It shows each worker question as its own step, and each message for a worker apart from a delegated task.

The workspace list marks each worker thread with its coordinator, and the coordinator's detail lists its workers in delegation order. The web sidebar leaves worker threads out. A badge above the coordinator's composer counts its running and waiting workers and opens a tray of them. The badge disappears when no worker runs or waits. A button in the title bar of every thread opens the panel and hides while the panel is open. The panel stays empty until the thread delegates a task. A worker opens in a resizable panel beside the coordinator, with an Overview of every worker. The panel can be maximized over the coordinator's conversation. The panel has no composer, because the coordinator answers a worker's question. The panel marks a pending question of a worker as waiting for the coordinator.

The server reconciles worker calls when it starts, when an execution ends, and once each second. It finds the open task runs through an index on the task events, the questions, and the run end events. It creates missing workers, submits missing inputs, continues worker runs that have no owner, and continues coordinators whose replies are ready or already committed. A committed reply still needs a continuation while only input, request preparation events, and an answer of the user follow it. A delivery repeats on each tick until the worker run has an owner or a reply, and a continuation that fails repeats on the next tick. This is the only recovery that starts without a request.

Only a worker call starts or continues a worker run. The server rejects client input and client settings changes for a worker thread, and a client that follows a worker thread does not continue its run. A client can still cancel a worker run. When the server starts, it cancels each open worker run that is not paused and took no input of an open task of its coordinator. It also withdraws a queued worker input that no open task holds.

A thread that the CLI creates is a coordinator, like a thread from the browser.

## Rendering

Same-origin HTTP carries workspace reads and commands through `WorkspaceRpc`. WebSocket carries `WatchWorkspace` for the sidebar and `WatchThread` for the selected thread through `WorkspaceLiveRpc`.
The server projects the thread history into a timeline of messages, work blocks, and run stops. A work block groups the reasoning, tool calls, retries, and compactions between two messages, and stays open while its run can still add steps.
Each message carries the time that the server recorded it. The browser shows the time of the first message above the timeline.
The browser renders assistant text, including streamed text, as Markdown through `effect/ui/html` `MarkdownParser.parseMarkdownLenient` and `Markdown.viewBlocks`. Raw HTML, islands, and other unsupported syntax stay as text. Links open in a new tab, and images render as links because the server policy loads no remote image.
A fenced code block colors its tokens with a Shiki highlighter that runs in the browser with the JavaScript regex engine, the `github-dark` theme, and a fixed set of grammars. The browser maps each theme color to a class, because the server blocks inline styles. A language outside that set stays plain text.
A work block draws its steps as a tree. A thought longer than four rendered lines folds behind a button that names its line count.
In a viewport wider than 1020 pixels, a drag resizes the web sidebar between 200 and 360 pixels. A drag far past its minimum collapses it. A button in the title bar collapses and expands it in any viewport wider than 760 pixels. A resize ends when the pointer that started it is released anywhere in the document.
The browser groups the timeline into turns that start at a user message. The latest turn fills at least the visible height above the composer, so a new user message scrolls to the top with the reply below it. The composer floats over the timeline, which scrolls under it. When a thread has more than one turn and the sheet is wider than 860 pixels, a turn navigator beside the timeline marks the turn in view, previews each turn on hover, and scrolls to a turn on click.
Each tool call carries a kind, a status, and a target. The target is one line of at most 160 characters from the arguments: the path, the pattern, the question, the task, or the paths of a patch. A patch also carries its line counts, read by the parser that applies it. A command and a script carry no target, because their text can hold a credential.
A code mode cell shows its nested tool calls instead of its `exec` call. The `exec` row stays above them when the call fails or the cell is interrupted, and it takes the status of the cell. A cell without nested calls keeps its `exec` row.
The server omits every other tool argument, all tool outputs, the accounts that serve runs, and system prompts from browser responses. `GetNewChat` lists the key and label of each connected provider account, and the thread detail names the account that the thread settings prefer. The model menu offers Automatic and each connected account of the model's provider when the provider has more than one.
While a thread runs, the browser names the run activity on the working line. It reads the activity from the streamed text or the kinds of the tool calls that still run. The server reports those kinds apart from the timeline, so a cell counts while the timeline hides its `exec` row. After a retry is scheduled, the line waits for the retry until its time passes.
The browser signs in through a one-time pairing link. The `/pair` page reads the token from the URL fragment, removes it from the address bar, and posts it to `POST /session`. The response body carries a signed session for 30 days, and the page keeps it in `localStorage`. Storage is scoped to the origin, port included. A cookie would be the wrong home, because browsers send cookies to every port of the host, so a dev server on another port and its logs would receive the session. The browser sends the session as a bearer on HTTP requests and on each RPC over the live socket. The request guard checks `Host` on every request and `Origin` on every `POST` and WebSocket upgrade. It requires the bearer on every `POST` except `POST /session`, including `POST /pairing`, and the `WorkspaceAccess` RPC middleware checks it on each call. Both accept the session or the CLI access token. `GET /` serves the app to every browser. A missing session, an HTTP `401`, or an `Unauthorized` error removes the stored session and shows the static `/locked` page. A socket error without `Unauthorized` only retries. A port change requires pairing again. See [ADR-0042](adr/0042-pair-the-browser-with-a-one-time-link.md).
The New chat screen creates a thread with its first input. The server owns every path, so the browser lists server folders when the project search starts with `~/` or `/`.
An added folder becomes a project in the thread database. A thread can use the current checkout, switch a clean checkout to another branch, or reuse a previous worktree.
A new worktree gets a `harness/<slug>` branch under `~/.harness/worktrees/<project>/`. The client input ID makes a repeated create return the same thread.
The separate preview mode is read-only and never opens the local database. Its transcript cases are recorded thread events that pass through the same timeline projection.

The frontend uses a thin browser entry, Effect UI queries, and feature-owned views. This organization takes inspiration from [Maple's local UI](https://github.com/MapleTechLabs/maple/tree/f0419351f83faebc7e6a49fe46455cd1e578a7cf/apps/local-ui). No Maple source code is used.

### Workspace streaming

`WatchWorkspace` sends the current, server-ordered thread list when a browser subscribes, including after a reconnect. Each new snapshot replaces the list. The selected thread's live detail still supplies its status in the sidebar.

One workspace watcher per server shares reads across subscribers and stops when the last subscriber leaves. It keeps only the latest pending snapshot for a slow subscriber. Thread creation and durable hints from any thread wake the watcher. Text hints do not. A five-second tick catches changes without a hint. The watcher spaces reads by at least 250 milliseconds, coalesces wakes in one slot, and sends a snapshot only when the list changes. Preview sends its list once.

### Thread streaming

`WatchThread` starts each subscription with a `Detail` frame, including after a reconnect. The detail includes any assistant text that has streamed but is not yet in the thread history. The HTTP `GetThread` response omits uncommitted text.

The server keeps the uncommitted text of a response as one draft per provider item index. Codex reports the output index and Claude reports the content block index with text deltas and closed items. The index is optional. Text without an index shares one draft. The run observer reports each closed text item before the item commits.

A committed text item with an index removes the whole draft with the same index, even when a later item closes first. A commit without an index trims its text from the front of the shared draft. If only the commit or only the draft has an index, the commit removes a draft only when its text identifies exactly one draft. The server ignores empty deltas and keeps at most 32 drafts per response.

The watcher sends the drafts in order of their first delta. A `Streaming` frame starts at the first UTF-16 offset that changed. A follower that joins during a response receives the uncommitted text only when one draft is open, so the CLI never prints interleaved text twice.

Observed appends, ownership changes, and thread commands wake the thread's watchers. A durable wake checks the revision. It reads the detail if the revision changed or the observed event sequence is ahead of the last detail. A two-second tick catches changes without a hint, such as a quota expiry. One wake slot per watcher coalesces hints instead of queuing events.

The watcher retains only the saved events it may need to reconcile uncommitted text. If the provider sends text before the observer sees an event, the watcher uses the first saved event for that response as the start of reconciliation. If there is no such event, it retains none. If the observer outpaces three detail reads, the watcher sends the third saved detail without uncommitted text and tries again on the next wake.

A text wake updates the uncommitted text without another SQLite read when the saved detail is current. The server sends a `Streaming` frame with a UTF-16 offset and replacement text. The browser replaces the detail or applies the text to its last assistant row. It never projects events. See [ADR-0032](adr/0032-push-thread-views-and-uncommitted-text.md).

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

- [T3 Code at `0353e27`](https://github.com/pingdotgg/t3code/tree/0353e276be35d8ab1a84d0d009db8c5bb7388cdd): the run timeline, the transactional outbox that ADR-0031 rejects, and the pairing link of ADR-0042.
- [T3 Code at `c4c0b71`](https://github.com/pingdotgg/t3code/blob/c4c0b716c2e144c3f8a0ddedd4dbe8a0d19fd616/apps/server/src/background/KeepAwake.ts) (MIT): the release grace of the sleep inhibitor and the `caffeinate` and `systemd-inhibit` commands that ADR-0043 adopts.
- [Orca at `594fe53`](https://github.com/stablyai/orca/tree/594fe53b6e3afc3cdab79367dbd6e4c0ef7834b1): worktrees, and the tasks, dispatches, and mailboxes that ADR-0031 rejects. Also the route of worker questions and messages through the coordinator.
- [pi at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a): the agent loop, compaction, and the Codex provider.
- [Codex at `d67d903`](https://github.com/openai/codex/tree/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd): tool dispatch during the stream, interrupts, phased compaction, and code mode.
- [Eta at `c179359`](https://github.com/0xfe-project/eta/tree/c1793598b1920ab13b96bb31e4e6f4fb7a7936b5): an agent loop that keeps failed responses out of the history, and code mode conveniences.
- [`pi-claude-cli` at `b410260`](https://github.com/dmmulroy/pi-claude-cli/tree/b4102609d865b688cb2885e0c7dd73a3206f9b67): Claude as a model through the Claude Code CLI, on Effect 4.
- [Tardigrade at `12818f8`](https://github.com/clavia-labs/tardigrade/tree/12818f854456f8d00d406990b37f30985796261e): compaction as events over the log, the usage-based context estimate, and the cut between tool exchanges. Also effect acceptance in the event log and delegation with a stable identity and a durable reply.
- [`@nothingrotf/compact` at `a50ff8f`](https://github.com/nothingrotf/pi-extensions/tree/a50ff8fbe6c2b043c2bfcb91113a9307e16a86cb/packages/compact): the compiled summary with source-linked excerpts, and recall.

Update this document when a change adds a component, moves a responsibility, or changes a flow.
