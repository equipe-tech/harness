# Harness tools

[ADR-0019](../../dev/docs/adr/0019-run-tools-without-approvals-or-a-sandbox.md) defines the tool execution policy.

Call `makeWorkToolsLayer()` from `@harness/tools/work-tools` to register the file and command tools. Code mode exposes that registry to JavaScript cells.

```ts
const toolRegistry = makeWorkToolsLayer().pipe(
	Layer.provide([FileMutationLocks.layerDirectory(lockDirectory), CommandSessions.layer]),
	Layer.provide(BunServices.layer),
)
```

The registry requires `ThreadStore` for `recall` and for command session events.

Share one `FileMutationLocks` layer from `@harness/tools/file-mutation-locks` and `CommandSessions.layer` from `@harness/tools/command-sessions` across threads and runs. `FileMutationLocks.layerDirectory` locks through files that every process with the same directory shares. `FileMutationLocks.layer` locks in process memory only. [ADR-0029](../../dev/docs/adr/0029-share-patch-locks-across-processes.md) defines the lock files. When the server needs `closeThread` for thread deletion, use `Layer.provideMerge` to retain `CommandSessions` at the composition boundary. The current agent loop has no thread deletion API. `BunServices.layer` supplies the platform dependencies. Supply `ToolWorkingDirectory` and `ToolOutputSpill` at the agent loop boundary. Paths can be relative to the thread's working directory or absolute. The tools are not sandboxed.

## File access and output

- `read` returns at most 2,000 lines and 50 KiB. It stops when the window fills and scans up to 8 MiB, including bytes skipped to reach the offset. It probes one more byte at the scan limit to distinguish EOF from a partial line. It reports a next offset for output truncation when the notice fits, not when the scan limit stops the read. It never spills.
- `apply_patch` validates the plan before writing. It accepts at most 4 MiB per input or file and retains at most 16 MiB of original and edited file contents, replacing the charge when an edit replaces a version. A separate cumulative matching budget charges for source text and line comparisons. Existing files are updated in place. A move renames the original regular file on the same filesystem to an unused path. An ordinary add uses the OS creation rules for its destination.
- `apply_patch` checks directory and file identities and writes through verified file handles. The file mutation service serializes overlapping paths and file identities among patches that share it. With `layerDirectory`, a patch waits up to 30 seconds for a patch in another process and then fails. Commands, reads from another run, and external processes do not take these locks. This is not a sandbox or a guarantee against concurrent directory-entry changes by another process.
- Until writes succeed, Harness keeps removed entries in private directories beside the original paths. Rollback restores those original entries and replays the saved bytes for in-place edits. The patch is not crash-atomic, and rollback can fail if an external process changes an affected path. If cleanup fails after a successful commit, the result identifies the backup directory to inspect.
- The runtime uses `ToolOutputSpill.forDatabase(filename)` for oversized text results and cell observations. Each thread has a private directory beside the database. Deleting the thread removes its files. Standalone callers of `ToolOutputSpill.layer(parent)` own cleanup of their per-layer temporary directory, which defaults to the OS temp directory. A failed spill still returns the original outcome status and a bounded preview. Structured content is preserved. Nested callers can omit the projection and receive the full result.

## Recall

- `recall` reads the stored events of the calling thread through `ThreadStore`. Provide the same `ThreadStore` layer to `makeWorkToolsLayer()` and to the agent loop.
- In a cell, `text(await tools.recall("Orchid"))` looks for one exact word or phrase. It shows matching user messages, answers, tool results and up to two following human messages per match, in order. Neighbors carry `following`. The overview marks shortened messages with `truncated`. Pass `next` unchanged to read the omitted interval in full pages. Use `{ topic: "Orchid", limit: 4000 }` for full pages from the start.
- `userQuery` matches any keyword in accepted user input and answers. Add `includeFollowing: true` to see one subsequent user message per match. Parse the JSON result and continue with `next` until it is absent. Cursors keep the original history boundary.
- `log` returns counts by source, event excerpts with sequences and timestamps, and a `more` flag. It selects the five newest events by default. Filter with `source` (user, assistant or tool), `from`, `through` and `limit` (1 to 10). Add `search` for an FTS5 search over 1 to 16 literal words. For example, `text(await tools.recall({ log: { source: "user", search: "orchid delivery" } }))` ranks events matching either word. If a read exceeds its budget, narrow the sequence interval with `from` and `through`. The response limit only changes how many excerpts you receive.
- Combine `tool`, `file` and `operation` (`read` or `change`) to find a specific observation. `since` and `until` include both endpoints in Unix milliseconds. Set `relatedTo` to a visible event sequence to restrict results to that run. A `signal` of `decision`, `correction` or `rationale` looks for English and Portuguese wording in user or assistant text. Open the source before relying on it.
- `text(await tools.recall({ log: { search: "station", file: "routes.txt", operation: "read" } }))` searches for a word in the matching read calls and their results. The first ranked search can build a [persistent search index](../../dev/docs/adr/0092-persist-thread-search-cursors.md).
- The runtime supplies `ThreadReferences` for same-project coordinator threads. For an explicit `[[thread:ID]]` in this run's accepted user input, use `{ log: { thread: "ID", search: "delivery" } }`. To open the source, use `{ log: { thread: "ID" }, sequence: 7 }` with optional `offset` and `limit`. The link alone grants access to accepted user text and answers.
- With [history sharing](../../dev/docs/adr/0093-scope-memory-to-the-project.md) enabled, use `{ sessions: {} }` to list other active coordinator threads in the project. `{ sessions: { search: "delivery" } }` returns matching excerpts. Follow `next` even after an empty page. Feed the returned encoded thread ID to `log.thread`. The project chooses whether to include replies and tool results. Worker access requires a separate grant.
- Use `{ memory: { query: "locale", kind: "Preference" } }` for a user-approved preference or `{ memory: { kind: "Decision" } }` for project decisions with citations. A citation alone does not grant access to the underlying thread. The tool can read saved notes and cannot edit them.
- `query` searches user input, assistant text, reasoning, tool results, and run notes by keyword. It ranks events by the number of matched keywords, then by recency, and returns five snippets per page.
- `sequence` returns the text of one event. `offset` and `limit` read long text in slices of at most 8,000 characters. A tool result includes the arguments of its call.
- [ADR-0013](../../dev/docs/adr/0013-compact-the-history-without-a-model-request.md) defines how a compacted history refers to these sequences. `recall` leaves out the results of its own calls. It also leaves out each `exec` or `wait` result that observed a cell after the cell called `recall`.

## Search and file discovery

- `search` takes a regex `pattern` by default. Set `literal` for plain text or `ignoreCase` to ignore case. Use `context` for up to 20 lines on each side. The tool returns `path:line: text` for matches and uses `-` separators for context. It orders matches by path and line number with ripgrep's `--sort=path`, which disables parallel scanning. It marks shortened lines, drops context before dropping matches at the byte cap, and reports omitted matches and context separately.
- `files` takes a `query`, a `glob`, both, or neither. With both, the query ranks the files that the glob selects. With neither, it lists files, shallowest first. A query ranks exact basenames first, path substrings second, and close names last. The fuzzy rank uses edit distance with adjacent transpositions over path segments or a path suffix. Queries ignore case and preserve literal backslashes on Unix. Shallower paths break score ties, then paths sort lexically. The tool ranks the listing in batches and keeps only enough candidates to fill the requested limit.
- Both tools default to 100 results, accept `limit` up to 1,000, and cap the response below 50 KiB. A supplied `glob` uses ripgrep syntax relative to the search root. Ripgrep's ignore rules apply, including its precedence for explicit paths and globs. The tools include hidden files and exclude `.git` metadata. They reject explicit paths to special files and paths that resolve into `.git`. Output paths are relative to the thread's working directory. Both tools hold a shared run lock and interrupt their ripgrep subprocess when cancelled. If ripgrep cannot read some paths, both tools keep the other results and add a line that names one of those paths.

### Ripgrep installation

Harness pins [`@vscode/ripgrep` 1.18.0](https://github.com/microsoft/vscode-ripgrep/tree/v1.18.0), the Microsoft-maintained npm package. Its platform-specific optional dependencies ship ripgrep, licensed under [MIT or the Unlicense](https://github.com/BurntSushi/ripgrep/tree/15.0.0#license). The macOS arm64 binary reports ripgrep 15.0.0. See the [upstream platform map](https://github.com/microsoft/vscode-ripgrep/blob/v1.18.0/build/platforms.js) for the release tags used to build other targets.

Bun checks each downloaded package against `bun.lock`. `search` and `files` check the installed binary against its platform SHA-256 pin in `src/ripgrep-binary.ts` before each search. A missing binary or mismatch returns a tool error for those tools. This does not isolate the binary from concurrent writes or replace the operating-system permissions described in [ADR-0019](../../dev/docs/adr/0019-run-tools-without-approvals-or-a-sandbox.md). Rerun `bun install --frozen-lockfile` with optional dependencies enabled to install the bundle. Harness does not look on `PATH`, run an install script for ripgrep, or download anything at tool runtime. When updating the package, refresh the binary hashes from the verified platform npm tarballs.

## Command sessions

- `exec_command` runs through `sh`, `bash`, `zsh`, `dash`, `ksh`, or `fish` on macOS and Linux. By default it uses the user's shell when that shell is `sh`, `bash`, `zsh`, `dash`, or `ksh`, and `/bin/sh` without login startup otherwise, so commands written for a POSIX shell work for a fish user and do not read startup files of a shell that the user does not use. Set `shell` to choose another shell, including `fish`. An unsupported shell falls back to `/bin/sh`. A `workdir` that does not exist or is not a directory fails with an error that names it. Set `login: false` to skip login startup or `tty: true` to allocate a terminal instead of pipes. `workdir` defaults to the thread's working directory. `CommandSessions` verifies bundled `rg` once when its layer starts. Commands prepend the verified directory to `PATH`, including after login startup. If verification fails, commands run without the prepend.
- `exec_command` returns at exit or after `yield_time_ms`, which defaults to 10,000 ms and is clamped to 250-30,000 ms. Pass the returned session ID to `write_stdin`. A script with the default yield time stays observed until it receives the result of that wait, plus one second. It yields sooner after four minutes, or 30 seconds after output that the model has not received.
- By default, `exec_command` closes stdin. To send text through `write_stdin`, set `stream_stdin: true` or `tty: true` when you launch the command. Polling and Ctrl-C work without either option.
- Writes default to 250 ms and accept 250-30,000 ms. Omit `chars` or pass an empty string to poll. Polls wait 5,000-300,000 ms and return early when the process exits.
- Each result drains only unread output. A session holds up to 1 MiB of unread output. `max_output_tokens` defaults to 10,000 and uses four UTF-8 bytes per token. Truncation keeps both ends and marks the dropped middle.
- Interrupt and cancel prevent launches and writes that have not started. After launch or input submission, they yield the running session. `exec_command` and nonempty `write_stdin` calls take the exclusive run lock until they return. Empty polls take no lock. Both tools return structured results. The last result returns the exit code, or `128 + signal` when a signal ended the process. The session ID no longer works after collection or restart.
- `exec_command` records `CommandSessionOpened` in the thread history when it returns a running session. `write_stdin` records `CommandSessionClosed` when it returns the exit. The thread runtime supplies `closeLostCommandSessions` through `CommandSessionRecovery`. The loop passes the open sessions while it owns the thread. Each missing session gets one closure in the history and a run note for the model. [ADR-0030](../../dev/docs/adr/0030-record-command-session-closure-in-thread-history.md) defines the events.
- Send Ctrl-C as the single character U+0003. Background jobs started with `&` end when the shell exits. Run a long-lived server in its own command session.
- A thread keeps at most 64 regular sessions. At the limit, prune the oldest exited session outside the eight most recently used. If none has exited, kill the least recently used session outside those eight. `CommandSessions.closeThread` and the layer finalizer kill the remaining process groups, including background commands.

### Background commands

- `background_command({ action: 'start', command, name?, completion?, timeout? })` starts a noninteractive command in the thread's working directory. The command accepts up to 8,192 UTF-16 code units, the name 120 and the last line preview 300. Give it a short, non-sensitive name for the timeline. The optional timeout is in positive seconds. Completion defaults to `notify`; `silent` requests no notification and `resume` asks the server to continue the coordinator on completion or error. The result contains the command ID and status. A `resume` start adds `next`, which tells the agent to end its turn. The server keeps a `resume` wait in the database, so a restart that loses the command continues the coordinator with a note and never runs the command again. A worker cannot use `resume`, because the server only continues a coordinator. The tool refuses it before it starts the command.
- `list` returns this thread's background commands. `output` takes an `id` and adds `output` and `truncated` to the command. Reads retain the latest 50 KiB and 2,000 lines. Only reading a finished command through this tool acknowledges its completion. The acknowledgment deletes the saved wait of a `resume` command. `stop` takes an `id` and requests termination. The command stays `stopping` until the process exits. A timeout is an error, not a user stop.
- Each thread has eight active slots, including stopping commands, and retains the last twenty finished commands. Regular sessions never appear in the background list and `write_stdin` cannot access background commands.
- The tool records `CommandSessionOpened` before publishing through `CommandSessions.background`. Subscribers receive `(threadId, id, command)` on publication, output and status changes. The third argument is `undefined` when a retained command is evicted or a thread closes. The server can read `list`, `log` and `pending` without acknowledging anything, call `stop`, and explicitly `acknowledge` a resume. While the server tracks exits, reconciliation also sees undelivered IDs after their log snapshots expire. The server releases those exit records only after delivery or thread cleanup.

### Watches

- `watch({ action: 'start', kind: 'check', name, command, timeout, interval? })` saves a wait for external state and returns at once with `next`, which tells the agent to end its turn. The tool exists only when the runtime provides `ThreadWatches`, which the server does for coordinators.
- The server runs `command` in the thread's checkout every `interval` seconds, from 10 to 3,600 with a default of 60. `timeout` is required, in seconds, up to seven days. The command must be read-only and noninteractive. Harness does not enforce the read-only rule. `start` checks its syntax.
- Exit 0 ends the watch with success. Exit 100 says that the condition can never hold. Any other exit means not yet, except 126 and 127. Those two, a check that cannot start, and a check that takes more than 60 seconds count as broken. After a broken check the interval doubles, up to one hour, and the fifth in a row ends the watch.
- The last check starts at the timeout at the latest, and its success counts. A check runs only while the saved checkout is still the one that the thread uses.
- The agent wakes with the result and the exit code. `output` takes an `id` and returns the last 2,000 characters of the last check, also after the watch ended. `list` returns the active watches with the last exit code. `cancel` takes an `id` and does not wake the agent.
- `watch({ action: 'start', kind: 'pullRequest', until, timeout, number?, repository? })` waits for a pull request instead. `number` defaults to the open pull request of the current branch, and `repository` to that of the checkout. An unclear target is an error that says what to pass.
- `until: 'checks'` ends when every check of the head finished, passed or not. `until: 'merged'` ends when the pull request merged or closed, left the merge queue, or got a new blocker. `start` returns the status and the known `blockers`, which end the watch only if they grow or come back.
- The outcome in `output` has `pullRequest` instead of a text: the `end` reason, the head, the status, the number and names of failed checks, and `unreadable` when GitHub could not be read. The run note omits the names. [ADR-0119](../../dev/docs/adr/0119-watch-a-pull-request-through-its-record.md) defines which state ends a watch.
- Each thread has up to eight active watches. They survive a server restart. [ADR-0117](../../dev/docs/adr/0117-keep-background-waits-in-the-database.md) defines the lifecycle.

Archiving or deleting a thread closes its sessions. There is no cross-thread memory cap or cleanup of orphaned process groups after a Harness crash. After a crash, a process may still run even though its session ID no longer works.

The schemas, yield defaults, and result format follow [Codex at `d67d903`](https://github.com/openai/codex/tree/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/core/src/unified_exec). Harness omits Codex's sandbox, approval, and environment routing arguments.

## Codex conformance

Harness takes a JSON `input` argument, as in the [older Codex JSON tool](https://github.com/openai/codex/blob/rust-v0.80.0/codex-rs/core/src/tools/handlers/apply_patch.rs#L279-L287). The pinned Codex release exposes a freeform tool instead.

| Behavior | Harness |
| --- | --- |
| Upstream scenarios, including CRLF and mixed endings in 023 and 024 | Matches the expected bytes except for move overwrite (010) and late failure (015). |
| Scenario 015, a late validation failure | Touches no targets. Codex leaves the first added file. |
| Move to the same path, a destination that already exists (including a symlink), or another filesystem | Rejects without changes. Codex can replace the destination or report success after removing the source. |
| Empty trailing-blank fallback at EOF | Anchors the insertion at the end rather than the current cursor. |
| Move source inode | Renames and updates the original inode, so hard links retain the file and see the edits. Rejects a symlink move source. |
| Delete a file and then add a child under its former path | Matches Codex. |
| Valid UTF-8 with NUL bytes | Matches Codex. Updates reject invalid UTF-8. |
| Whitespace around chunks and lone CR | Matches the pinned binary: a blank update line is context, as is a space-prefixed whitespace line. The patch transport splits on LF or CRLF. In the source file, lone CR is a line ending. |

## Attribution

The adapted Apache-2.0 material is `src/codex-patch/patch-parser.ts`, `src/codex-patch/patch-text.ts`, `src/codex-patch/fixtures/scenarios/`, and the tool description in `src/apply-patch.ts`. They derive from [`BeautyyuYanli/codex-apply-patch` at `5c17debe91d1123e2fc74ff1976186d01cb5689f`](https://github.com/BeautyyuYanli/codex-apply-patch/tree/5c17debe91d1123e2fc74ff1976186d01cb5689f), which pins [OpenAI Codex `ab8f7b6`](https://github.com/openai/codex/tree/ab8f7b69143d462f0b57403f3d1ae8637613754c). The license and notice are in `src/codex-patch/`. Harness does not port the Rust CLI, streaming parser interface, or Codex environment routing.

The `read` range and truncation behavior and the per-file write ordering follow [pi at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a). See `LICENSE.pi` for pi's MIT license.
