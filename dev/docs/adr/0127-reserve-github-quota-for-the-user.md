# ADR-0127: Reserve GitHub quota for the user

**Date:** 2026-12-27

**Status:** Accepted

## Context

Harness, its agents, and the terminal of the user share the GraphQL quota of one GitHub login.
Harness stopped reading only after GitHub refused a request. A merge or a refresh then failed until the quota reset.

## Decision

1. Every GraphQL query also asks for `limit` and `remaining`. The server keeps the latest reading of each login in memory.
2. Automatic pull request reads stop while less than a tenth of the quota is left. They resume when it resets, or when another login with enough quota becomes active. While they pause, the server asks for the active login once a minute through the REST API.
3. A refresh, opening a pull request, a comment, and a merge keep using the remaining quota.
4. The pause reaches the browser as a `RateLimited` hold with `reserved: true`. Older browsers show it as a rate limit.

## Invariants

- A reserved quota never blocks a request that the user starts.
- A late reply never raises the remaining quota or restores an older reset window.
- The reserve of one login never pauses the reads of another.

## Alternatives considered

- **Poll `rate_limit` in the background.** The reads already return the same numbers.
- **Slow the reads down as the quota falls.** The schedule becomes harder to explain, and the user still has no guaranteed share.

## Consequences

Pull request state can be stale until the reset, and automatic completion and agent waits on pull requests pause with it.
Agents that call `gh` directly can still spend the reserved share.

## References

- [ADR-0116](0116-show-one-record-and-status-per-pull-request.md) defines the read schedule.
- [Pull request limits](../../../apps/server/src/pull-request-limits.ts) owns the pause.
