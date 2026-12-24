# ADR-0104: Reuse the cell VM

**Date:** 2026-12-24

**Status:** Proposed

**Changes:** Items 4 and 5 of [ADR-0083](0083-pace-cell-worker-starts.md)

## Context

[ADR-0083](0083-pace-cell-worker-starts.md) gives each pooled cell a new QuickJS VM and returns a worker only after VM disposal. The worker then creates a WebAssembly instance, allocates its memory and evaluates the prelude before each short cell. The host also sends the compiled engine module with every start, although a pooled worker already received it.

A cell must not observe an earlier cell. QuickJS keeps its globals, jobs, promises and handles in the linear memory of its WebAssembly instance, so a copy of that memory taken before guest code runs describes a pristine VM.

## Decision

A pooled worker keeps one QuickJS VM and restores a pristine copy of its linear memory between cells. The host sends the engine module only when the worker does not hold it.

1. The first cell on a worker runs in a fresh VM. After a clean completion, the worker prepares a VM with the prelude, captures its memory and keeps it for the next cell with the same tool names.
2. Before the worker accepts another cell, it restores the complete memory image. Each cell then receives a new random seed and time origin.
3. The worker verifies the location of the random state and the time origin when it captures an image. If verification fails, every cell on that worker gets a fresh VM.
4. The worker discards the VM when its memory grew, a host callback threw, the tool names changed or the VM served 100 cells.
5. A worker returns to the pool only after successful execution, clean protocol completion and no outstanding guest calls or interrupt. Each cell still gets its own message channel, closed after use. Any other outcome retires the worker and its VM.
6. The host records the engine module that it sent to each worker. A start omits the module when the worker already holds the same one. A worker without a module refuses the start.

Admission, the start window, the pool size, idle expiry and the journal contract in ADR-0083 do not change. Historical replay, durable cells and dedicated workers keep a fresh VM and the original prelude.

## Invariants

- A cell cannot observe globals, prototype changes, pending jobs, promises or stored values from an earlier cell.
- Two cells never share a random sequence or a time origin.
- A worker that did not complete cleanly never serves another cell.

## Alternatives considered

- **A fresh VM per cell.** It gives the same isolation but repeats instantiation and prelude evaluation for each short cell.
- **A new QuickJS context in a shared runtime.** Contexts share the heap, the job queue and the memory limit, so isolation would depend on engine cleanup.
- **Resetting known globals.** A guest can change any reachable object, and a list of resets cannot prove that it is complete.

## Consequences

Each pooled worker holds a memory image in addition to its live VM. A cell that grows the memory costs a rebuild after it finishes, and a start that arrives during the rebuild waits for it. A worker that alternates between tool catalogs rebuilds its image each time.

The random state and time origin depend on the memory layout of the pinned engine. An engine upgrade that changes the layout falls back to fresh VMs, and the reuse tests fail.

When this decision is accepted, ADR-0083 needs a link to it from its status.

## References

- [VM image and lifecycle](../../../packages/agent-loop/src/cell-vm.ts)
- [Random seed and time origin](../../../packages/agent-loop/src/cell-vm-seed.ts)
- [Engine delivery](../../../packages/agent-loop/src/cell-worker-pool.ts)
- [Worker session](../../../packages/agent-loop/src/cell-worker-session.ts)
- [Isolation tests](../../../packages/agent-loop/src/cell-vm.test.ts)
- [Engine delivery tests](../../../packages/agent-loop/src/cell-engine.test.ts)
