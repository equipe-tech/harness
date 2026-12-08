# ADR-0041: Mention skills by name and store the resolved path

**Date:** 2026-12-08

**Status:** Accepted

## Context

The approved composer lists skills under `/` beside the commands, and a chosen skill becomes a chip in the message text. A skill is a directory with a `SKILL.md` file whose front matter has a `name` and a `description`. Project skills live in `.agents/skills` under a working directory, and personal skills live in `~/.agents/skills` on the server machine.

The model needs the skill instructions, but the history must stay provider-neutral and reconstructible as [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) requires. The `read` tool reads an absolute path and does not expand `~`. A new thread can run in a checkout that differs from the project that New chat shows, because `CreateThread` can switch a branch or create a worktree.

## Decision

A skill mention is a reference that the server resolves once, at submission, to an absolute `SKILL.md` path on the server machine. The request tells the model to read that file. Harness never copies the skill text into the history at submission.

1. `ListSkills` lists the skills of a scope: the project skills of the directory that the server selects for a thread or a new chat, then the personal skills. A skill needs a `SKILL.md` with a non-empty `name` and `description` in its front matter. Within one source, the first directory in name order wins a repeated name.
2. The client sends `Skill { name, source }`, with `source` either `Project` or `Personal`, and never a path. The text in the range is `/` plus the name.
3. The server resolves the target against the working directory of the thread, or against the final checkout of a new thread before it creates the thread, and against the expanded home directory. It stores `Skill { name, source, path }` in `InputQueued`. A target that its source does not have fails as `InvalidInput`.
4. The request projection adds a note after the user text that names the stored path and tells the model to read the file and follow it. It is the mention-note projection of [ADR-0040](0040-carry-mentions-as-ranges-over-the-input-text.md), so the sent request, the context estimate, recall, and the compaction summary carry the same note. The projection reads no file.
5. A repeated input ID compares the submitted `{ name, source }`, never the stored path. A retry returns its receipt even after the skill directory disappears.

## Alternatives considered

- **Embed the skill text at submission.** The history would hold a snapshot that survives a moved database, but every mention would add the whole file to each later request and to the stored event, and an edit to the skill would never reach the thread.
- **Resolve the path at request time.** The history would hold only the name. A request would then depend on the current skill catalog, and the same history could produce a different request after a skill moves or another skill takes the name.
- **Accept a path from the client.** The browser would choose which file the model reads, and the receipt would depend on a path that the browser cannot verify.

## Consequences

The path is a live reference on the server machine. A database restored on another machine replays the same note, and the read can fail or return other bytes. Harness never substitutes another skill with the same name. A change to the skill file after submission reaches the next read, so replaying a selection does not reproduce its bytes.

The model's `read` of the skill is a normal tool call, and its result enters the history like any other tool result. Skill text therefore enters the history after a read, never at submission.

A new worktree that lacks a project skill rejects the input after the server created the worktree and before it creates the thread. The worktree stays for the worktree reclaim.

## References

- [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) defines the provider-neutral history.
- [ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md) lets the `read` tool read any absolute path.
- [ADR-0040](0040-carry-mentions-as-ranges-over-the-input-text.md) defines mentions and the note projection.
- [`skills.ts`](../../../apps/server/src/skills.ts) discovers and resolves skills.
- [`mention-notes.ts`](../../../packages/agent-loop/src/mention-notes.ts) writes the request notes.
