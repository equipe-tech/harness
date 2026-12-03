# Harness tools

[ADR-0019](../../dev/docs/adr/0019-run-tools-without-approvals-or-a-sandbox.md) defines the tool execution policy.

Register `read` from `@harness/tools/read`, `makeApplyPatch` from `@harness/tools/apply-patch`, `makeSearchTools` from `@harness/tools/search-tools`, and `makeCommandTools` from `@harness/tools/command-tools`.

```ts
const toolRegistry = Layer.effect(
	ToolRegistry,
	Effect.all([makeApplyPatch, makeSearchTools, makeCommandTools]).pipe(
		Effect.map(([applyPatch, searchTools, commandTools]) =>
			ToolRegistry.make([read, applyPatch, ...searchTools, ...commandTools]),
		),
	),
).pipe(
	Layer.provide([FileMutationLocks.layer, CommandSessions.layer]),
	Layer.provide(BunServices.layer),
)
```

Share `FileMutationLocks.layer` from `@harness/tools/file-mutation-locks` and `CommandSessions.layer` from `@harness/tools/command-sessions` across threads and runs. When the server needs `closeThread` for thread deletion, use `Layer.provideMerge` to retain `CommandSessions` at the composition boundary. The current agent loop has no thread deletion API. `BunServices.layer` supplies the platform dependencies. Supply `ToolWorkingDirectory` and `ToolOutputSpill` at the agent loop boundary. Paths can be relative to the thread's working directory or absolute. The tools are not sandboxed.

## File access and output

- `read` returns at most 2,000 lines and 50 KiB. It stops when the window fills and scans up to 8 MiB, including bytes skipped to reach the offset. It probes one more byte at the scan limit to distinguish EOF from a partial line. It reports a next offset for output truncation when the notice fits, not when the scan limit stops the read. It never spills.
- `apply_patch` validates the plan before writing. It accepts at most 4 MiB per input or file and retains at most 16 MiB of original and edited file contents, replacing the charge when an edit replaces a version. A separate cumulative matching budget charges for source text and line comparisons. Existing files are updated in place. A move renames the original regular file on the same filesystem to an unused path. An ordinary add uses the OS creation rules for its destination.
- `apply_patch` checks directory and file identities and writes through verified file handles. The file mutation service serializes overlapping paths and file identities among patches that share it. Commands, reads from another run, and external processes do not take these locks. This is not a sandbox or a guarantee against concurrent directory-entry changes by another process.
- Until writes succeed, Harness keeps removed entries in private directories beside the original paths. Rollback restores those original entries and replays the saved bytes for in-place edits. The patch is not crash-atomic, and rollback can fail if an external process changes an affected path. If cleanup fails after a successful commit, the result identifies the backup directory to inspect.
- The direct response runner projects oversized text results with `ToolOutputSpill.layer(parent)`. The default parent is the OS temp directory. One private `harness-tool-output-*` directory per layer instance groups files by thread, with the call ID in each filename. The operator owns cleanup: remove that thread's spill directory when its history no longer needs the files, or let the OS temp retention policy purge it. A failed spill still returns the original outcome status and a bounded preview. Structured content is preserved. Nested callers can omit the projection and receive the full result.

## Search and file discovery

- `search` takes a regex `pattern` by default. Set `literal` for plain text or `ignoreCase` to ignore case. Use `context` for up to 20 lines on each side. The tool returns `path:line: text` for matches and uses `-` separators for context. It orders matches by path and line number with ripgrep's `--sort=path`, which disables parallel scanning. It marks shortened lines, drops context before dropping matches at the byte cap, and reports omitted matches and context separately.
- `files` takes exactly one of `query` or `glob`. A query ranks exact basenames first, path substrings second, and close names last. The fuzzy rank uses edit distance with adjacent transpositions over path segments or a path suffix. Queries ignore case and preserve literal backslashes on Unix. Shallower paths break score ties, then paths sort lexically. The tool ranks the listing in batches and keeps only enough candidates to fill the requested limit.
- Both tools default to 100 results, accept `limit` up to 1,000, and cap the response below 50 KiB. A supplied `glob` uses ripgrep syntax relative to the search root. Ripgrep's ignore rules apply, including its precedence for explicit paths and globs. The tools include hidden files and exclude `.git` metadata. They reject explicit paths to special files and paths that resolve into `.git`. Output paths are relative to the thread's working directory. Both tools hold a shared run lock and interrupt their ripgrep subprocess when cancelled.

### Ripgrep installation

Harness pins [`@vscode/ripgrep` 1.18.0](https://github.com/microsoft/vscode-ripgrep/tree/v1.18.0), the Microsoft-maintained npm package. Its platform-specific optional dependencies ship ripgrep, licensed under [MIT or the Unlicense](https://github.com/BurntSushi/ripgrep/tree/15.0.0#license). The macOS arm64 binary reports ripgrep 15.0.0. See the [upstream platform map](https://github.com/microsoft/vscode-ripgrep/blob/v1.18.0/build/platforms.js) for the release tags used to build other targets.

Bun checks each downloaded package against `bun.lock`. Before each subprocess, Harness checks the installed binary against its platform SHA-256 pin in `src/ripgrep-binary.ts`. This catches changes between tool calls. It does not isolate the binary from concurrent writes or replace the operating-system permissions described in [ADR-0019](../../dev/docs/adr/0019-run-tools-without-approvals-or-a-sandbox.md). A missing binary or mismatch returns a tool error. Rerun `bun install --frozen-lockfile` with optional dependencies enabled to install the bundle. Harness does not look on `PATH`, run an install script for ripgrep, or download anything at tool runtime. When updating the package, refresh the binary hashes from the verified platform npm tarballs.

## Command sessions

- `exec_command` runs through the user's shell on macOS and Linux. Set `shell` to override it, `login: false` to skip login startup, or `tty: true` to allocate a terminal instead of pipes. `workdir` defaults to the thread's working directory. Harness verifies bundled `rg` before launch and prepends its directory to `PATH`, including after login startup.
- `exec_command` returns at exit or after `yield_time_ms`, which defaults to 10,000 ms and is clamped to 250-30,000 ms. Pass the returned session ID to `write_stdin` to send input or poll. Writes default to 250 ms and use the same range. Empty polls wait 5,000-300,000 ms. A poll returns early when the process exits.
- Each result drains only unread output. A session holds up to 1 MiB of unread output. `max_output_tokens` defaults to 10,000 and uses four UTF-8 bytes per token. Truncation keeps both ends and marks the dropped middle. The direct runner can still spill a reply larger than 50 KiB.
- Interrupt and cancel yield active command calls without stopping their processes. Both tools take the exclusive run lock, but it covers only the call, not a command that keeps running after yield. The last result returns the exit code, or `128 + signal` when a signal ended the process. The session ID no longer works after collection or restart.
- A thread keeps at most 64 sessions. At the limit, prune the oldest exited session outside the eight most recently used. If none has exited, kill the least recently used session outside those eight. `CommandSessions.closeThread` and the layer finalizer kill the remaining process groups.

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
