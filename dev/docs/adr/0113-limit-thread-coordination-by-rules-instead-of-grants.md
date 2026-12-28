# ADR-0113: Limit thread coordination by rules instead of grants

**Date:** 2026-12-25

**Status:** Accepted

**Related:** Amends [ADR-0107](0107-coordinate-independent-threads-through-requests.md) and [ADR-0108](0108-complete-and-snooze-threads-without-archiving-them.md)

## Context

ADR-0107 left coordination off and asked the user for three grants per project, one grant per recipient and a separate revocation for each started thread. ADR-0108 added completion rules that a project could inherit or replace, with a preview, an explicit save and a revision conflict. The project page showed all of them.

The grants did not contain an agent. Tools already run [without approvals or a sandbox](0019-run-tools-without-approvals-or-a-sandbox.md). The limits that stop runaway work are in the server: the cap on outstanding requests, the refusal of request chains and the user's sole right to answer questions.

[Eta](https://github.com/0xfe-project/eta/tree/9b4202b7ebdde8a1bd5d337567f26567c8c0ad8b) lets agents contact other groups by default. Its [service](https://github.com/0xfe-project/eta/blob/9b4202b7ebdde8a1bd5d337567f26567c8c0ad8b/apps/eta/src/captain/service.ts) bounds them with constants, and its settings apply to every project.

## Decision

We will let coordinators of one project work together by default, bound them with fixed server limits, and keep one set of thread rules for every project.

1. **One switch.** `coordination` in `workspace_settings` turns collaboration off for every project. A missing value means on. Off refuses new requests, pending delivery, discovery and organization.
2. **Project scope.** A coordinator can discover and contact every other unarchived coordinator of its project. Discovery returns titles and group names, without conversation text. [History sharing](0093-scope-memory-to-the-project.md) still controls recall.
3. **Answers included.** A completed request returns its final answer to the sender.
4. **Organization on request.** Agents can rename, pin, group, archive, complete and reopen threads of the project. The tool descriptions tell them to do so only when the user asks. The server does not verify that the user asked. The [write contract](0108-complete-and-snooze-threads-without-archiving-them.md#write-contract) still protects pinned, unread, failed and unfinished threads from completion.
5. **Global completion rules.** The user chooses an inactivity period and whether a merge completes a thread. Each edit saves one rule. There is no project override, preview or suggestion for closed pull requests. A thread can still opt out.

The request limits, ownership, delivery and recovery of ADR-0107 and the completion conditions of ADR-0108 do not change.

## Rollout

- The global completion rules saved by an earlier build stay in effect. Project overrides, coordination grants and revocations are ignored.
- Collaboration starts on, including in projects where the user had turned it off.
- The older tables and project rows stay in the database, so an older build finds its own grants again. It ignores the new switch.
- `EditThreadGroup` replaces the `GroupThreads` RPC, whose reply carried the grants. A page and a server from different builds refuse the group edit without changing anything.
- Any thread can now record the first request, which is a [one-way boundary](../runbooks/roll-back-before-thread-requests.md) for the database.

## Alternatives considered

- **Keep the grants and hide them behind an advanced section.** The default would still be off, and an agent could not find the thread it needs.
- **Keep collaboration off by default.** The user would have to find a setting before asking one thread to work with another.
- **Route every request through one global coordinator.** Eta offers this as a second mode. Harness has no such agent, and adding one is a separate decision.

## Consequences

The project page keeps its name, folder and removal. The user can no longer allow a single recipient or set different rules per project. A thread can spend the quota of another thread without a prior grant, within the request limits.

Every user-started run of a coordinator now receives the coordination tools, which adds their definitions to its model requests.

## References

- [Access check](../../../packages/agent-loop/src/coordination-append.ts)
- [Thread rules](../../../apps/server/src/thread-rules.ts)
- [Rules in Settings](../../../apps/web/src/settings/components/ThreadRulesSection.ts)

## Notes

- 2026-12-27: [ADR-0129](0129-wake-the-sender-of-a-thread-request.md) also gives the coordination tools to a run that background work or an outcome woke, if all that work belongs to runs that had them. A run that continues another run has the authority of that run. Runs that the user did not start with a message can send at most 32 requests after the user last wrote or answered a question. Request chains stay refused.
- 2026-12-28: [ADR-0130](0130-send-one-way-notices-between-threads.md) gives a run that another thread's request started `send_notice`, `tools.threads` and `tools.thread_status`, and no other coordination tool. Request chains stay refused.
