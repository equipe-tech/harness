# ADR-0048: List model-invocable skills in the system prompt

**Date:** 2026-12-09

**Status:** Accepted

## Context

[ADR-0041](0041-mention-skills-by-name-and-store-the-resolved-path.md) lets a person mention a skill, and the request tells the model to read its `SKILL.md` file. Without a mention, the model cannot know that a skill exists, so it never chooses one for a task by itself.

The Agent Skills format at agentskills.io proposes progressive disclosure. The system prompt lists the name, the description, and the location of each skill, and the model reads the file when a task matches. The pi coding agent (`formatSkillsForPrompt` in `@earendil-works/pi-coding-agent` 1.8.0) and Eta at [`46dec778`](https://github.com/0xfe-project/eta/blob/46dec778/packages/eta-harness/src/prompts/skills-block.ts) render this block and read the file with their normal tools. MomongaCode at [`27769a8`](https://github.com/yuuichieguchi/MomongaCode/tree/27769a8/packages/skills) adds an `activate_skill` tool. `pi-better-skills-tool` at [`0e16e3b`](https://github.com/IgorWarzocha/howaboua-agent-stuff/tree/0e16e3b/packages/pi-better-skills-tool) removes the block and offers a `skills` tool that lists categories on demand.

The thread catalog stores the system prompt when it creates a thread, and the Codex provider and the Claude process keep a cached prompt prefix per thread.

## Decision

Thread creation appends an `<available_skills>` block after the project instructions, and the model reads a listed file with the `read` tool. Harness adds no skill tool.

1. The block lists the skills that `ListSkills` returns for the working directory of the new thread: project skills, then personal skills.
2. A skill stays in the block only when its front matter omits `disable-model-invocation` or sets it to `false`. Any other value keeps the skill out of the block. `ListSkills` still returns the skill, so a person can mention it.
3. A name that appears in both sources lists only the project skill.
4. Each entry has the name, the description, and the absolute `SKILL.md` path, escaped as XML text. The block uses the wording of the pi coding agent.
5. A description longer than 1024 characters is cut with an ellipsis. Entries stop at 32 KiB, and a closing line counts the skills that the block leaves out.
6. Without a visible skill, the system prompt has no block.

## Alternatives considered

- **Add an `activate_skill` tool.** A tool could validate the name and keep an active skill through compaction, but the `read` tool already reads any absolute path, and the model would need two ways to load one file.
- **List skills through a tool on demand.** A tool keeps the prompt small for large categorized catalogs. It costs one more model turn, and the model can skip the call. The current catalogs are small enough to sit in the cached prefix.

## Consequences

The model can choose a skill without a mention. The block adds roughly one line of description per skill to every request, and the prompt cache absorbs it after the first request.

The catalog is fixed when the thread is created, like the project instructions. A skill created, renamed, or removed later does not change the block of an existing thread, and a listed path can stop existing. A worker thread inherits the block of its coordinator. A failure to list skills leaves the block out, so thread creation never fails or leaves a new worktree behind because of the catalog. The block freezes names, descriptions, and paths only. A read opens the file that is at the saved path at that time.

Skill descriptions come from the repository and from the home directory of the server user. They have the same trust as the `AGENTS.md` files that the prompt already carries.

A skill read is a normal tool call, so its text enters the history only after the model reads it, as [ADR-0041](0041-mention-skills-by-name-and-store-the-resolved-path.md) states for mentions.

## References

- [ADR-0041](0041-mention-skills-by-name-and-store-the-resolved-path.md) defines skill discovery and mentions.
- [`skill-catalog.ts`](../../../apps/server/src/skill-catalog.ts) renders the block.
- [`thread-creation.ts`](../../../apps/server/src/thread-creation.ts) adds it to the system prompt.
- [`skills.test.ts`](../../../apps/server/src/skills.test.ts) covers the block.
