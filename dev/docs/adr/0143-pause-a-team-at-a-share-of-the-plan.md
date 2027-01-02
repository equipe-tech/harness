# ADR-0143: Pause a team at a share of the plan

**Date:** 2027-01-02

**Status:** Proposed

**Amends:** the limits of a team in [ADR-0142](0142-coordinate-a-team-from-an-existing-thread.md)

## Context

A team can use the whole window of a subscription while its user is away. The user then has nothing left for other work. Harness pauses a run only when the provider refuses it at 100%.

[Cost is an estimate at API prices](0128-estimate-the-cost-of-each-response.md), and a subscription does not charge it. The provider reports the used share of each [quota window](../../../GLOSSARY.md) and its reset time. That share covers the whole account, including work outside the team.

## Decision

The user can set a share of the plan, from 10% to 95%, at which the team pauses. It is off by default. No agent tool reads or changes it.

1. The unit is the used share of a quota window of the account. The interface says that it covers the whole account.
2. The loop checks the limit before each model request of a member or of its workers, with the account and model of that request. A side chat is exempt.
3. At the limit, the loop sends nothing, tries no other account and records the `RunPaused` of a usage limit with `teamLimit`. Requests and tools in progress finish, so usage can pass the limit.
4. A missing, expired or future reading, or a window of another model family, pauses nobody.
5. A run that answers the user is exempt until it ends, with its workers. The user can always reach a member.
6. The pause reuses the scheduled quota resume. Raising or removing the limit schedules the members that are now below it at once. At the reset, a run that is still at the limit waits for the next reset.
7. A stop by the user removes the pause and its schedule. No change of the limit or reset starts that run again.
8. A paused member keeps its task, and the Board does not list the task as stopped.
9. Clients alert once for each account and window, through the alerts of the thread.

## Alternatives considered

- **Limit in money or tokens.** Neither says how much of the plan is left.
- **A new pause reason.** An older build could not read a thread that holds it. An optional field on a known reason stays readable.
- **Cancel requests in progress.** It loses work that the plan already paid for and hides its usage.

## Consequences

The limit is not exact. Each active member and worker can finish one request, other work uses the same account, and the provider rounds the share. An account that reports no window has no limit, and the channel says so.

If the database cannot answer the check after two retries, the request goes out and the server logs a warning.

An older build ignores `teamLimit`. It shows the pause as a usage limit and does not enforce the team limit.

## References

- [`team-limit.ts`](../../../apps/server/src/team-limit.ts) owns the rule and its storage.
- [`request-limit.ts`](../../../packages/agent-loop/src/request-limit.ts) connects it to the loop.
- [`quota-resume.ts`](../../../apps/server/src/quota-resume.ts) continues the paused runs.
