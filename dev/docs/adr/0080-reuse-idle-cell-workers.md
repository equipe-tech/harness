# ADR-0080: Reuse idle cell workers

**Date:** 2026-12-19

**Status:** Superseded by [ADR-0083](0083-pace-cell-worker-starts.md)

**Supersedes:** The requirement in [ADR-0020](0020-run-cells-in-quickjs-workers.md) to end the Bun worker after every cell.

## Context

A run can execute many short cells. Each cell needs its own QuickJS VM, interrupt flag, output and nested calls. Creating a Bun worker for every VM also loads the worker module graph and starts another host runtime. A cell waiting on a tool can keep that worker busy across several model requests.

## Decision

The work tool services own a scoped pool of up to eight Bun workers. Each worker serves one cell at a time. Each cell still gets a fresh QuickJS VM.

1. A cell takes a pool slot if one is immediately available. Otherwise the runtime starts a dedicated worker. This keeps a waiting cell in one thread from blocking another thread. The eight live workers per thread limit still applies. Durable cells, historical replay and callers without the pool use dedicated workers.
2. A pooled execution gets a new message channel. The runtime sends the start and transfers one port to the worker. Results, output, nested calls, cancellation and the final acknowledgment use only that channel. Each side closes its port before another execution can use the worker.
3. The worker acknowledges reuse after disposing the VM and its handles. This requires successful execution, no outstanding guest calls and no interrupt. The host also checks for protocol errors, scope failure and worker exit. Failure to confirm a clean stop keeps the existing interrupt, termination and abandonment deadlines.
4. An idle worker becomes eligible for removal after ten seconds. Closing the service releases its workers. A failed worker leaves the pool before its slot becomes available again.

## Contract

The event log still records the cell start before execution and the terminal state after nested calls settle and the cell releases its slot. `CellEnded.workerShutdown` records an attempted shutdown as `Closed` or `Abandoned`. Returning a healthy worker to the pool omits this optional field. Its absence makes no claim about a worker's lifetime. No saved event needs conversion.

## Alternatives considered

- **Keep creating one worker per cell.** This pays startup and teardown costs on every call, including consecutive calls in the same run.
- **Share a QuickJS VM.** This could expose earlier globals or retain pending guest jobs across executions.
- **Queue every cell behind a fixed number of workers.** A full pool of suspended cells could block the work needed for those cells to finish.

## Consequences

Short cells can reuse the host runtime between threads. A burst may still require more than eight live workers across the process. Idle workers retain memory until expiry or service shutdown. A stalled worker still has a bounded shutdown path.

## References

- [Worker pool](../../../packages/agent-loop/src/cell-worker-pool.ts)
- [Worker session](../../../packages/agent-loop/src/cell-worker-session.ts)
- [Isolation and lifecycle tests](../../../packages/agent-loop/src/cell-worker-pool.test.ts)
