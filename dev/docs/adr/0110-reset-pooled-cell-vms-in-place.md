# ADR-0110: Reset pooled cell VMs in place

**Date:** 2026-12-24

**Status:** Accepted

**Supersedes:** Items 4 and 5 of [ADR-0083](0083-pace-cell-worker-starts.md) (except idle expiry and service shutdown).

## Context

Instantiating a fresh QuickJS WebAssembly instance and allocating a new `MessageChannel` on every pooled cell churns ~1.31 MiB of WebAssembly linear memory per turn, triggering synchronous garbage collection pauses inside `WebAssembly.instantiate()` and inflating `CellStarted` to first nested tool call latency. Dedicated workers still need fresh VMs and the original prelude source because durable checkpoints hash that source into their digest ([ADR-0074](0074-suspend-read-only-cells.md)).

## Decision

Reuse a persistent session-tagged channel and a post-prelude QuickJS VM snapshot inside pooled cell workers, resetting linear memory in place between clean cells while keeping dedicated workers isolated.

1. Each pooled worker communicates over its persistent worker channel with monotonic `session` IDs rather than creating a `MessageChannel` per cell. The host sends `Configure` with the compiled WebAssembly module and shared tool catalog only when either changes.
2. The [reusable VM cache](../../../packages/agent-loop/src/cell-vm.ts) compiles the pooled prelude once, warms QuickJS singleton handles, binds host callback indirections, and captures a post-prelude linear memory snapshot per `(wasm, names)` pair.
3. After sending a clean `Done` result with no pending guest calls and no interrupt, the worker restores linear memory, the stack pointer, the runtime/context pointers, the memory limit, and the interrupt handler in place before sending `Stopped { reusable: true }`.
4. The cache disposes and replaces a VM whenever its linear memory exceeds 2 MiB, after 1,024 resets, on a guest failure, pending call, interrupt, or `(wasm, names)` mismatch. `pooledPrelude` installs a lazy `Math.random` seeded from host `crypto.getRandomValues` on first use so restored snapshots never repeat random sequences, and the WASI monotonic clock origin resets on every cell lease so `performance.now()` starts near zero per cell without leaking prior cell durations.
5. If a pooled start fails validation or execution cannot leave the VM clean, the worker returns the session-tagged error and `Stopped { reusable: false }` receipt on the persistent worker channel, and the host retires that worker.
6. Admission, monotonic 250 ms burst start pacing, pool capacity, dedicated fallbacks, ten-second idle expiry, and service shutdown from [ADR-0083](0083-pace-cell-worker-starts.md) remain in force.

## Alternatives considered

- **Keep fresh `QuickJS.create()` per cell.** Avoids linear memory reset logic but keeps per-cell WebAssembly instantiation and GC churn on every short turn.
- **Restore via `QuickJS.restore()` per cell.** Still allocates and instantiates a fresh WebAssembly instance per cell, removing little of the instantiation cost.
- **Reuse a single VM without memory reset.** Cannot reliably isolate prototype mutations, global properties, or pending microtasks across cells.

## Consequences

Warm pooled cells avoid per-cell WebAssembly instantiation, `MessageChannel` creation, and repeated module/catalog clones while preserving full guest state isolation. Each warm pooled worker holds one post-prelude snapshot (~1.3 MiB) plus one bounded VM (at most 2 MiB linear memory) until idle expiry. Dedicated workers remain unchanged for durable checkpoints, historical replay, and pool overflow.

## References

- [Reusable VM cache](../../../packages/agent-loop/src/cell-vm.ts)
- [Worker session protocol](../../../packages/agent-loop/src/cell-worker-session.ts)
- [Pooled prelude](../../../packages/agent-loop/src/cell-prelude.ts)
- [VM cache tests](../../../packages/agent-loop/src/cell-vm.test.ts)
- [Pool isolation and lifecycle tests](../../../packages/agent-loop/src/cell-worker-pool.test.ts)

2026-12-27: For a catalog-only change, `Configure` sends `wasm: 'Reuse'` instead of cloning the same module into a new worker-side object. This requires a previously configured module. The cache still replaces the VM when the module or the ordered tool names change.
