# ADR-0083: Pace cell worker starts

**Date:** 2026-12-20

**Status:** Accepted in part. Items 4 and 5 (except idle expiry and service shutdown) superseded by [ADR-0110](0110-reset-pooled-cell-vms-in-place.md).

**Supersedes:** [ADR-0080](0080-reuse-idle-cell-workers.md)

## Context

Independent threads can request short JavaScript cells together. Creating a dedicated Bun worker whenever all reusable workers are busy repeats startup and teardown during the burst. A fixed pool can also fill with cells waiting for tools that depend on other threads.

## Decision

The work tool services pace ordinary cell starts separately from ownership of a worker. Each worker still serves one cell at a time.

1. Reserve one of the thread's eight slots before waiting. A failed launch or a stopped cell returns its slot. A stop can interrupt the wait before the worker starts.
2. Allow eight ordinary cells to start together. Each returns its start permit on release or after 250 milliseconds, whichever comes first. The window belongs to an admitted cell. Waiting cells cannot all time out into dedicated workers at once.
3. Keep up to 16 reusable workers so another eight cells can run while the first eight wait on tools. An admitted cell uses a dedicated worker if all 16 are occupied. Historical replay, durable cells and callers outside the pool keep using dedicated workers.
4. Each pooled execution gets a new message channel and QuickJS VM. A worker can retain the compiled built-in prelude. It evaluates the prelude in each fresh VM and compiles guest source there. Guest handles and pending jobs belong to that VM alone.
5. Return a worker only after VM disposal, successful execution, clean protocol completion and no outstanding guest calls or interrupt. Close the ports after use. Retire a failed worker before releasing its pool slot. Idle workers expire after ten seconds. Service shutdown releases the pool.

## Contract

The journal records the start before admission and the terminal state after nested calls settle and the thread slot returns. `CellEnded.workerShutdown` records an attempted shutdown as `Closed` or `Abandoned`. An absent field makes no claim about the worker's lifetime.

## Alternatives considered

- **Immediate dedicated workers.** The number of startups in a burst grows with the number of cells.
- **Fixed concurrency.** Suspended calls could block the work that would let them finish.
- **A deadline on every waiter.** Many queued cells could create workers at the same instant when their deadlines expire.

## Consequences

An ordinary cell may wait before it starts. Its run can still cancel it, and the existing execution timeout includes the wait. The start window limits the rate at which slow cells accumulate. The process can exceed 16 live workers during sustained demand, and an idle pool can hold more memory until expiry.

## References

- [Admission and worker pool](../../../packages/agent-loop/src/cell-worker-pool.ts)
- [Cell playback](../../../packages/agent-loop/src/cell-playback.ts)
- [Worker session](../../../packages/agent-loop/src/cell-worker-session.ts)
- [Isolation and lifecycle tests](../../../packages/agent-loop/src/cell-worker-pool.test.ts)

## Amendment on 2026-12-24

[ADR-0110](0110-reset-pooled-cell-vms-in-place.md) keeps admission, start pacing, pool capacity, dedicated fallbacks, idle expiry and service shutdown. It replaces per-cell message channels and per-cell VM creation/disposal on pooled workers with a persistent session-tagged worker channel and bounded in-place QuickJS linear memory snapshot resets.
