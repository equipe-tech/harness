# ADR-0049: Load directory instructions when tools touch a subdirectory

**Date:** 2026-12-09

**Status:** Accepted

## Context

Thread creation puts each `AGENTS.md` from the Git root down to the working directory in the system prompt, and the thread catalog stores that prompt. An `AGENTS.md` below the working directory, such as `packages/app/AGENTS.md`, never reaches the model, although it states the rules for the files that the model reads and changes there.

The pi extension `@nothingrotf/subdir-context` at [`88d6833`](https://github.com/nothingrotf/pi-extensions/tree/88d6833/packages/subdir-context) delivers these files in a message after the tool results that first reach their directory, once per file and branch, and again after a change or a compaction. MomongaCode at [`27769a8`](https://github.com/yuuichieguchi/MomongaCode/blob/27769a8/packages/context/src/instructions.ts) loads them for touched paths into a pinned context layer.

The history must stay provider-neutral and reconstructible, as [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) requires, and the providers cache the request prefix.

## Decision

Before each model request, after any compaction, the loop appends an `InstructionsLoaded` event with the text of each new or changed `AGENTS.md` below the working directory on the paths of completed tool calls. The request projection turns the event into a run note after those tool results. The step is idempotent, so a continuation, a resumed run after a restart, and a retry after a compaction all reach it.

1. The touched paths are the file operations that tools declare for completed calls, direct and nested, from the first entry that the latest compaction keeps. Today `read` and `apply_patch` declare file operations.
2. For each path, the loop takes each directory strictly below the working directory down to the path, outer first, and reads its `AGENTS.md`. Paths are resolved with symlinks, and a directory or file outside the working directory loads nothing.
3. The event stores each file as its path relative to the working directory, its text, and whether an earlier event of the same context carried other text. The loop reads at most 32 KiB of a file. A longer file ends with a line that names the file to read for the rest. One event carries at most 64 KiB of text, outer files first, and the next request sends the rest.
4. A file whose text equals the latest delivery in the current context is skipped. A compaction that cuts a delivery makes the file eligible again.
5. The note states that each file applies to its directory and below, adds to the project instructions, and does not approve actions that already ran.
6. The timeline shows the event as a work step that names the loaded paths.

## Alternatives considered

- **Store only the path, as a skill mention does.** A replay would read the current file, so the same history could produce another request, and the provider cache would miss after an edit.
- **Add the files to the system prompt.** The prompt would change during a thread and invalidate the cached prefix of every later request.
- **Read the directories that `search` and `files` list.** A listing names many directories that the model never works in.

## Consequences

The model receives the rules of a package when it first reads or changes a file there, and again after the file changes or a compaction removes it. The note arrives after the tool ran, so it cannot change a call that already happened. Commands that `exec_command` runs load nothing, because the loop does not parse shell commands.

Each request reads the `AGENTS.md` of every touched directory in the current context. The event stores at most 32 KiB of text for each file and 64 KiB in total.

A deleted `AGENTS.md` stays in the context until a compaction cuts its delivery. The loop records no withdrawal, because a missing file and a failed read look the same to it.

The touched paths are the normalized paths that tools declare, so a path such as `link/../app/main.ts` loads the rules of `app`, even when `link` is a symlink and the tool read another file. The containment check still applies to the resolved path. Physical paths would change the file identity that compaction summaries use.

The containment check resolves the file before the loader opens it. A concurrent writer inside the working directory could swap a directory for a symlink between the two steps, and Node offers no open call that stays below a directory. The `read` tool accepts any absolute path, so this gap exposes no file that the model cannot already read.

## References

- [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) defines the provider-neutral history.
- [ADR-0013](0013-compact-the-history-without-a-model-request.md) defines the compaction cut.
- [ADR-0048](0048-list-model-invocable-skills-in-the-system-prompt.md) describes the system prompt of a new thread.
- [`directory-instructions.ts`](../../../packages/agent-loop/src/directory-instructions.ts) finds and records the files.
- [`run-notes.ts`](../../../packages/agent-loop/src/run-notes.ts) writes the note.
- [`directory-instructions.test.ts`](../../../packages/agent-loop/src/directory-instructions.test.ts) covers the behavior.
