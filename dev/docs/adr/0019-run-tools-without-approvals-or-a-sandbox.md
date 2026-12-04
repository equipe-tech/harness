# ADR-0019: Run tools without approvals or a sandbox

**Date:** 2026-12-03

**Status:** Accepted

## Context

[ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md) gives the agent loop ownership of tool execution and approvals. The file and command tools need a policy that works the same way for every provider.

## Decision

Run tools with the Harness process's OS permissions, without approval requests and without an OS sandbox, as pi does. Use the thread's worktree as the default working directory, not as a path restriction.

The agent loop still owns execution. It validates arguments, applies the declared run lock mode, commits the start before invoking the tool, and records the result. Direct calls and future nested calls use this same pipeline. This changes the approval policy in ADR-0009, not its ownership rule. A later decision could add an approval step here. The proposed code mode runtime remains isolated. `exec_command` and `write_stdin` both take the exclusive run lock. A command does not declare which paths it changes, and input can cause further changes. A command that yields can keep running after the call releases the lock.

## Alternatives considered

- **Codex sandbox with escalation.** An OS sandbox limits the files and resources a tool can reach, and a user can approve exceptions. This would add platform-specific policy and escalation to the first tools. Worktree separation and OS permissions are the initial operating model instead.
- **Claude Code permission rules.** Allow, ask, and deny rules can limit which tools and operations an agent uses. Harness would need its own rule evaluation and approval interaction for consistent behavior across providers. Defer these until there is a reason to ship them.
- **Restrict tool paths to the worktree.** This would constrain the file tools but not command tools, which can open paths directly through their processes. It would not enforce one boundary across the tool set without an OS sandbox.

## Consequences

- An agent can read, change, or delete files the Harness process can access, including files outside its worktree. There is no approval prompt to catch a mistake.
- Prompt injection in files or tool output can cause an agent to disclose reachable credentials or other private data through model requests or future network-capable tools. Keep credentials outside the account or environment that runs Harness when the agent does not need them.
- The worktree is the main operational safety boundary, but it does not enforce access. Concurrent agents can still read and modify the same files or reach other worktrees. The run lock and file mutation lock coordinate specific tool calls, not all agent activity.
- No provider's permission settings authorize Harness tools. Revisit this policy if approval or containment becomes necessary.

## Later clarification

2026-12-03: `exec_command` keeps the exclusive run lock until it returns. `write_stdin` selects its lock mode after decoding the call. A nonempty write takes the exclusive lock. An empty poll takes no lock. Cancel and interrupt prevent a pending launch or write. Once a process is launched and registered, or input is submitted, either stop requests the running result instead of killing the session. If the loop cannot record a new session handle, it releases the unpublished session.

## References

- [ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md), [ADR-0012](0012-run-the-agent-loop-item-by-item.md), and [ADR-0014](0014-work-through-code-mode.md).
- [pi safety guidance at `d1b37c4`](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/coding-agent/docs/security.md).
