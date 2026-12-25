# ADR-0051: Trace the local server to a file

**Date:** 2026-12-10

**Status:** Accepted

## Context

A developer who asks what Harness is doing, and what it costs the machine, has no record to read. On 2026-12-10 a full disk produced 99 SQLite test failures that looked like code failures, and a load average of 45 came from `bun test` workers that one thread had launched through `exec_command`. The server process itself used 166 MB and 0 to 2% CPU. Finding that took `ps`, `top`, and `df` by hand while the work still ran. The useful answer is attribution: which thread, tool call, model response, or command process used the time, CPU, and memory.

The server owns every execution, as [ADR-0003](0003-run-agents-through-one-local-server.md) requires, so one process sees every tool call, model response, and command process. Effect creates a span for each `Effect.withSpan`, and a custom `Tracer` receives every span that ends. Bun 1.4.6 constrains the measurements:

- `Subprocess.resourceUsage()` reports CPU time that includes the waited-for descendants of a process, and `maxRSS` of the largest single process, not the sum of concurrent processes.
- `perf_hooks.monitorEventLoopDelay` and `performance.eventLoopUtilization()` are stubs. A 300 ms busy loop read 21 ms and all zeros. A timer that measures how late it fires detected a 400 ms block as 353 ms.
- `fs.statfs` works.

## Decision

`harness server` appends one NDJSON file, `threads.sqlite.trace.ndjson` next to the canonical database, and `harness trace` summarizes it.

1. `packages/contracts/src/server-trace.ts` defines the `TraceRecord` schema, a tagged union of `Span` and `Vitals`. The server encodes and the CLI decodes every line through it.
2. `runLocalServer` installs a tracer that turns each ended span into a `Span` record, with its parent span ID, start time, duration, status, and primitive attributes. Only `runLocalServer` installs it. The preview server and tests keep the native tracer unless a test provides one.
3. One writer fiber owns the file. Spans and vitals go into a dropping queue of 10,000 records, and the fiber appends each batch asynchronously with mode 0600. It does not follow a link, and it appends only to a regular file that belongs to the user and that no other user can read or change. Past 20 MB the file moves to `threads.sqlite.trace.ndjson.1`, which replaces the previous rotated file. A failed write logs one warning until a write succeeds again and drops the batch. It never fails the server. The server flushes the queue when it stops.
4. Spans cover four boundaries: `ToolPipeline.call` around one tool call, `Model.response` around one provider stream, `Command.process` from launch to the exit of each command process, failed when the process exits nonzero or by a signal, and `Server.stall` for an event loop that fires more than 2 seconds late.
5. Every 30 seconds the server writes a `Vitals` record: its RSS and heap, its CPU over the interval, the largest loop lag over the interval from a 100 ms timer, the 1-minute load average and CPU count, the free bytes of the database volume, and one entry per direct child process subtree from `ps`. A subtree whose root has an open `Command.process` span is a `command`, `claude` and `codex` are `provider`, and `caffeinate` and `systemd-inhibit` are `inhibitor`. Below 1 GiB free, the server logs one warning until the volume recovers.
6. `DeleteThread` removes the deleted threads from the trace. After it closes their command sessions, the writer rewrites both files without the spans whose `threadId` names a deleted thread, and it drops their later spans for the life of the server. The deletion waits for the rewrite. A failed rewrite logs one warning and does not fail the deletion. The thread history is the record that a user deletes, so the trace keeps no command text of a deleted thread.
7. The tracer drops a successful span shorter than 10 ms without events, except `Command.process`, which it always records. HTTP request spans are disabled at the source, as RPC spans already were. Slow SQL statements from `@effect/sql` stay, because a slow statement is the first symptom of a full or contended disk.

## Contract

| Span | Attributes |
| --- | --- |
| `ToolPipeline.call` | `tool`, `threadId`, `runId`, `toolCallId`, `nested`, `outcome` |
| `Model.response` | `provider`, `model`, `threadId`, `runId`, `firstEventMs`, `outcome`, and on a response end `stopReason`, the four token counts, and `cacheWriteOneHourTokens` when the provider reports the one-hour part of the cache write |
| `Command.process` | `threadId`, `toolCallId`, `pid`, `tty`, `exitCode` or `signal`, `cpuUserMs`, `cpuSystemMs`, `largestPeakRssBytes` |
| `Server.stall` | `lagMs`, `rssBytes`, `heapUsedBytes`, `loadAverage` |

`largestPeakRssBytes` names what Bun reports: the peak of the largest single process in the tree. The concurrent sum of a command tree appears in the `command` entries of `Vitals`.

## Alternatives considered

- **Effect metrics over RPC to a web panel.** Metrics in memory vanish on a restart or crash, and a panel needs UI before it answers anything.
- **A SQLite table.** It competes with the thread database writer, and it fails exactly when the disk is full.
- **`monitorEventLoopDelay` for loop lag.** Bun 1.4.6 stubs it, so it reports a fraction of a real block.

## Consequences

One file answers which thread and tool call ran, for how long, and at what CPU and memory cost, after the fact and after a crash. The command text is not in the trace. It is in that thread's history. The file grows by about 1 KB per tool call and 40 KB per idle hour, far below 5 MB per hour in ordinary use, and stays under 40 MB with its rotated file. The sampler costs about 0.35% of one core at idle, mostly from the 100 ms loop probe.

A command process span ends at process exit, so a session that outlives its tool call keeps its span open. A process group killed with SIGKILL may leave orphans whose usage Bun cannot report, and orphans that the operating system reparents leave the server subtree in `Vitals`. `ps` CPU on Linux averages over the process lifetime, and on macOS it decays over recent samples.

More spans need evidence that a question cannot be answered from these four.

## References

- [ADR-0003](0003-run-agents-through-one-local-server.md) makes the server the only executor.
- [`server-trace.ts`](../../../packages/contracts/src/server-trace.ts) defines the record schema.
- [`server-trace.ts`](../../../apps/server/src/server-trace.ts) owns the tracer and the writer.
- [`server-vitals.ts`](../../../apps/server/src/server-vitals.ts) samples vitals and stalls.
- [`command-process-span.ts`](../../../packages/tools/src/command-process-span.ts) records command processes.
- [`trace-command.ts`](../../../apps/cli/src/trace-command.ts) and [`trace-summary.ts`](../../../apps/cli/src/trace-summary.ts) read the trace.
- [Reading the server trace](../runbooks/read-the-server-trace.md).
