# ADR-0068: Load personal instructions from the shared agents folder

**Date:** 2026-12-15

**Status:** Accepted

## Context

[ADR-0050](0050-load-personal-instructions-from-the-harness-home.md) put the personal instructions in `~/.harness/AGENTS.md`. Personal skills already live in `~/.agents/skills`, which several tools share. A person who uses Harness, Codex, and Claude keeps the same general rules, such as language, commit, and review preferences, in one file per tool.

`~/.harness` holds the state of Harness: the thread database, locks, worktrees, and account directories. No other tool reads it, and it is not a place for files that a person edits.

## Decision

Thread creation reads `~/.agents/AGENTS.md` of the server user instead of `~/.harness/AGENTS.md`, under the heading `# ~/.agents/AGENTS.md`.

1. The order, the read before the checkout, the missing-file rule, and the `InvalidSettings` rejection of ADR-0050 still apply.
2. Harness state stays in `~/.harness`.
3. `CreateProject` and `CloneRepository` refuse a destination inside `~/.harness` or `~/.agents` before they create any folder. The server resolves the destination and each reserved folder through their nearest existing folder, so a missing parent or a symbolic link cannot hide the match. A client cannot turn the personal file into a folder, place repository content in the shared folder, or create a project inside Harness state.

## Rollout

Harness no longer reads `~/.harness/AGENTS.md`. A person who has that file moves it to `~/.agents/AGENTS.md`. A tool that reads its own file, such as `~/.codex/AGENTS.md`, can point to the shared file through a symbolic link.

## Alternatives considered

- **Keep `~/.harness/AGENTS.md`.** General rules would stay duplicated per tool, and the personal files would sit apart from the personal skills.
- **Read both files.** A second personal layer adds an order to explain for little gain, since project files already hold rules specific to a project.
- **Move all Harness state to `~/.agents`.** Credentials, session keys, and the database would sit in a folder that other tools read and write, and existing worktrees and stored paths would need migration.

## Consequences

New chats read the rules from the shared file when it exists. Existing threads keep their saved prompt, and workers inherit the saved prompt of their coordinator. A rule written for another tool reaches Harness too, so the shared file must stay tool-neutral.

## References

- Supersedes [ADR-0050](0050-load-personal-instructions-from-the-harness-home.md).
- [ADR-0041](0041-mention-skills-by-name-and-store-the-resolved-path.md) places personal skills in `~/.agents/skills`.
- [`project-prompt.ts`](../../../packages/thread-runtime/src/project-prompt.ts) builds the prompt.
- [`reserved-folders.ts`](../../../apps/server/src/reserved-folders.ts) decides whether a destination is reserved.
