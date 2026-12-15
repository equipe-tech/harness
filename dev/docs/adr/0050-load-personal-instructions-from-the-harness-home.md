# ADR-0050: Load personal instructions from the Harness home

**Date:** 2026-12-09

**Status:** Superseded by [ADR-0068](0068-load-personal-instructions-from-the-shared-agents-folder.md)

## Context

Thread creation puts a base instruction and each `AGENTS.md` from the Git root down to the working directory in the system prompt. A person who uses Harness across projects has no place for rules that apply to every thread, such as language, commit, or review preferences.

The pi coding agent reads `~/.pi/agent/AGENTS.md`, and Codex reads `~/.codex/AGENTS.md`, before the project files. Harness already keeps its state under `~/.harness` on the server machine.

## Decision

Thread creation reads `~/.harness/AGENTS.md` of the server user and puts it after the base instruction and before the project files, under the heading `# ~/.harness/AGENTS.md`.

1. Thread creation reads the file before it switches a branch or creates a worktree. A missing file adds no section. Any other read failure rejects thread creation as `InvalidSettings`, like a project file, and the server logs the file and the reason.
2. The project files come later, so a more specific rule follows the personal rule.
3. The thread catalog stores the prompt, so a later edit reaches only new threads.
4. `CreateProject` refuses a destination whose real path is inside `~/.harness`, so a client cannot turn the personal file into a folder and block every thread creation.

## Alternatives considered

- **Read `~/AGENTS.md`.** That file belongs to no tool, and other agents on the same machine can read it with other intent.
- **Read `~/.agents/AGENTS.md` next to personal skills.** The `.agents` folder holds skills that several tools share, and their instruction files differ per tool.

## Consequences

Every new thread on the server carries the personal rules. A worker thread copies the saved prompt of its coordinator, so it carries the personal rules from the creation of the coordinator, or none for a coordinator created earlier. The file size has no limit, as for the project files.

## References

- [ADR-0048](0048-list-model-invocable-skills-in-the-system-prompt.md) describes the rest of the system prompt.
- [`project-prompt.ts`](../../../packages/thread-runtime/src/project-prompt.ts) builds the prompt.
- [`project-prompt.test.ts`](../../../packages/thread-runtime/src/project-prompt.test.ts) covers the order.
