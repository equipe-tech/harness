# Read the server trace

Use this when Harness or the machine feels slow, a disk fills, or tests fail in ways that look like code failures, and you need to know which thread, tool call, model response, or command process used the time, CPU, and memory.
`harness server` writes the trace. [ADR-0051](../adr/0051-trace-the-local-server-to-a-file.md) describes the records and their limits.

## Before you start

- The trace belongs to the database of the server you ask about. Set `HARNESS_DATABASE` to that database when it is not `~/.harness/threads.sqlite`.
- Only the user who runs the server can read the trace file.
- The trace holds command text, working directories, thread IDs, and SQL statement text. Do not paste it into a public issue without reading it first.

## Steps

1. Summarize the recent window:

   ```sh
   harness trace --since "1 hour"
   ```

   `--since` takes an Effect duration such as `"30 minutes"` or `"2 hours"`. Without it, the summary covers the current file and the rotated `.1` file.

2. Read the sections in order.
   - **Spans** lists each span name with its count, failures, and p50, p95, and max duration. A slow `Model.response` points at the provider. A slow `ToolPipeline.call` with a slow `Command.process` points at the command. A failed `Command.process` exited nonzero, exited by a signal, or did not launch.
   - **Tokens by model** totals the prompt, cache read, cache write, the one-hour part of the cache write, uncached input, and output of each model, with the cache hit rate. `REWRITTEN` counts cache writes beyond the growth of the prompt since the previous response of the same thread. A high value means the provider wrote an unchanged prefix again, because the cache expired or the prefix changed. A `1H WRITE` below `CACHE WRITE` means part of the cache used the five-minute TTL.
   - **Threads by prompt tokens** lists the five threads with the largest prompt totals, their largest single prompt, hit rate, and rewritten tokens.
   - **Command processes by CPU time** and **by peak RSS** name the exit code or signal, the thread, the tool call, and the command text. CPU time includes the descendants that the command waited for. Peak RSS is the largest single process in the tree.
   - **Server vitals** gives the server RSS, heap, CPU, loop lag and stalls, the host load, the lowest free space on the database volume, and the peak RSS per child group. The `command` group sums the concurrent processes of each command tree.
   - **Persisted history writes** counts one `ThreadStore.write` per SQLite append transaction, not per row. Commit latency p95 is the nearest-rank duration of successful transactions, including waiting for the writer and committing. Throughput is the number of events in successful transactions divided by the observed wall-clock seconds in the summary header, including idle time. A batch of five contributes five events but only one latency sample. Failed and interrupted writes are separate counts and contribute no events. Writes are selected by completion time. A zero-length window has no rate; a window with no commits has no commit p95. Older traces have no write spans, and dropped or rotated records can undercount writes.

   Compare adjacent windows with similar write load. If p95 rises or failures appear, check free space and slow SQL spans. Compare their timestamps with `loopLagMaxMs` in the 30-second vitals samples and with `Server.stall` spans (the 100 ms loop probe fired more than 2 seconds late). Lag is server-wide: a simultaneous spike warrants checking server CPU and child processes, not assuming SQLite caused it. Low throughput alone can mean the server was idle.

3. Follow one thread or process in the raw file when the summary is not enough:

   ```sh
   trace="${HARNESS_DATABASE:-$HOME/.harness/threads.sqlite}.trace.ndjson"
   grep '"threadId":"<thread id>"' "$trace" | jq -c '{name, durationMs, status, attributes}'
   jq -c 'select(._tag == "Vitals") | {at, cpuPercent, loopLagMaxMs, loadAverage, children}' "$trace"
   ```

   Each span carries `traceId`, `spanId`, and `parentSpanId`, so a `Command.process` points at its `ToolPipeline.call`, and a top-level tool call points at its `Model.response`.

## Verify

The summary names a window that covers the time of the problem, and the record count is above zero. A server that ran at least 30 seconds has at least one vitals sample.

## Back out

Reading the trace changes nothing. To discard it, stop the server and remove `threads.sqlite.trace.ndjson` and `threads.sqlite.trace.ndjson.1`. The server creates a new file on its next record.

## If it fails

| Symptom | Cause | Action |
| --- | --- | --- |
| `No trace records in <file>.` | The server for that database never ran with tracing, or `HARNESS_DATABASE` names another database | Check the path that the message names against the server that you ask about |
| `unreadable lines skipped` | A crash cut the last line, or a newer server wrote a record shape that this CLI does not know | Use a CLI from the same checkout as the server |
| A command process you expected is missing | The process still runs, so its span has not ended | Look for its PID in the `command` children of the latest vitals |
| `Could not write the server trace.` in the server log | The disk is full or the directory is not writable | Free space on the database volume. The server keeps running and drops records until a write succeeds |
| Many SQLite `Failed to execute statement` test failures | The disk is full, not the code | Check `Disk free` in the summary and `df -h` before you debug the tests |
