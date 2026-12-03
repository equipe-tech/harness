# ADR-0017: Run tools without approvals or a sandbox

**Date:** 2026-12-03

**Status:** Proposed

## Context

[ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md) gives the agent loop ownership of tool execution. [ADR-0012](0012-run-the-agent-loop-item-by-item.md) and [ADR-0014](0014-work-through-code-mode.md) describe where approval would happen if required. The first file tools need a policy that works the same way for every provider.

## Decision

Run tools with the Harness process's OS permissions, without approval requests and without an OS sandbox, as pi does. Use the thread's worktree as the default working directory, not as a path restriction.

The agent loop still owns execution. It validates arguments, takes the run lock, commits the start before invoking the tool, and records the result. Direct calls and future nested calls use this same pipeline. An approval step could be added there by a later decision. This does not change the proposed isolation of the code mode runtime itself.

## Alternatives considered

- **Codex sandbox with escalation.** An OS sandbox limits the files and resources a tool can reach, and a user can approve exceptions. This would add platform-specific policy and escalation to the first tools. Worktree separation and OS permissions are the initial operating model instead.
- **Claude Code permission rules.** Allow, ask, and deny rules can limit which tools and operations an agent uses. Harness would need its own rule evaluation and approval interaction for consistent behavior across providers. Defer these until there is a reason to ship them.

## Consequences

- An agent can change or delete anything the Harness process can, including files outside its worktree. There is no approval prompt to catch a mistake.
- The worktree is the main operational safety boundary: it separates normal edits from the main checkout but does not enforce access. Run Harness under an account or environment with only the access the operator intends to grant.
- No provider's permission settings authorize Harness tools. If approval or containment is needed later, revisit this decision without moving execution into providers.

## References

- [ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md), [ADR-0012](0012-run-the-agent-loop-item-by-item.md), and [ADR-0014](0014-work-through-code-mode.md).
- [pi safety guidance at `d1b37c4`](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/coding-agent/docs/security.md).
