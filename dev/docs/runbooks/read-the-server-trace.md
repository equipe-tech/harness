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

   `--since` takes an Effect duration such as `"30 minutes"` or `"2 hours"`. Without it, the summary covers both current and rotated `.1` files for server diagnostics and browser reports. The header and history write rate use the server trace window, not the separate browser files.

2. Read the sections in order.
   - **Spans** lists each span name with its count, failures, and p50, p95, and max duration. A slow `Model.response` points at the provider. A slow `ToolPipeline.call` with a slow `Command.process` points at the command. A failed `Command.process` exited nonzero, exited by a signal, or did not launch.
   - **Browser workspace recoveries** appears only with valid reports. It groups by detected cause and verified outcome (`Snapshot`, `Delta` or `Synchronized`). Compare the report count, prior connected p50 and recovery p50/p95/max. Durations come from the browser, not the duration of the HTTP handler. Values at the seven-day cap are lower bounds.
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

## Diagnose repeated reconnects

Distinguish a stalled server loop from a lost connection. A long SQLite span overlapping a stall is a lead, not proof of the disconnect reason. For an awake, active server, target zero `Server.stall` records and zero unplanned reconnects over 30 minutes of comparable work. Count reconnects at the client, not from the stall count. A missing client observation or a trace that rotated before the window started is inconclusive.

Use `harness trace --since "1 hour"` to count observed recoveries received in that hour, not unique outages. Multiple browsers can report the same incident. A report can cross a window boundary. A closed tab, an unrecovered session, an older version or a failed report can leave no record. A server-wide bucket admits a burst of 16 reports and refills at 16 per minute. Excess reports are dropped before creating spans. Reports use a separate 64-entry queue and rotate independently at 1 MiB, so overload and rotation can also reduce counts. These are client observations, not a server availability metric.

Compare receipt times with nearby `Server.stall`, `database.reader.wait`, `database.worker.reply` and vitals records. A ping timeout during high loop lag warrants checking the host. A socket close without a stall is not proof of a network fault. A snapshot after an invalid frame can be an intentional fallback. The following prints only bounded recovery fields:

```sh
trace="${HARNESS_DATABASE:-$HOME/.harness/threads.sqlite}.trace.ndjson"
for file in "$trace.recoveries.1" "$trace.recoveries"; do
  [ -f "$file" ] || continue
  jq -c 'select(.name == "Browser.workspaceRecovery") | {startedAt, cause: .attributes.cause, outcome: .attributes.outcome, recoveryMs: .attributes.recoveryMs}' "$file"
done
```

In the browser console, filter for `workspace.disconnected` and `workspace.recovered`. The cause distinguishes a ping timeout, a socket error, an ended subscription and a typed unavailable reply. Recovery measures from detected failure to the first replacement list, not from the start of a physical outage. The thread detail can arrive separately. On the server, `db.worker.role` identifies reader or writer SQL spans. A long worker span is not by itself a server stall. Compare `database.reader.wait` (waiting for admission, with priority and queue depth for that class) against `database.worker.reply` (waiting for a posted request, with role and operation). The latter includes worker execution, reply transfer and event loop scheduling, not just SQLite time. Successful spans shorter than 10 ms are normally omitted. Do not infer full-population percentiles from this trace.

From the checkout, run the following without a live server or provider account:

```sh
bun test ./apps/web/src/workspace/services/WorkspaceClient.test.ts ./apps/server/src/thread-execution.test.ts
bun test ./packages/agent-loop/src/database-pool.test.ts ./apps/web/src/App.recent-thread.test.ts ./apps/web/src/App.outbox.test.ts
bun apps/server/scripts/benchmark-workspace.ts --reconnect
bun apps/server/scripts/benchmark-workspace.ts --reactive
```

The tests use controlled subscriptions and disposable infrastructure. A workspace update after 12 seconds of simulated silence must arrive without an intervening reconnect. After another 22 seconds of silence, retain the last list as reconnecting until a fresh list replaces it. A repeated send must produce one durable receipt and the reconnected timeline must match saved history. These checks do not measure browser paint or real network latency.

The [benchmark](../../../apps/server/scripts/benchmark-workspace.ts) uses a temporary WAL database with 500 threads, 100,000 events and completed delegations in every third thread. Allow 1 GiB of free space. Compare the same script, machine, Bun version and load before and after a change. Run three times without other builds. Keep the JSON and machine conditions in the issue or pull request, not the repository.

| Signal | Measurement | Initial target |
| --- | --- | --- |
| `openTaskRunsMs` | Start of recovery scan to decoded open runs | p95 at most 10 ms |
| `workspaceMs` | Start of workspace read to all 500 decoded summaries | p95 at most 50 ms |
| `turnMs` | Start of a write behind another connection's lock to the next event loop turn | Below 100 ms, with `pendingAtRelease: true` |
| `settledMs`, `outcome`, `saved` | Same start to write settlement, then an independent history read | `Committed` and exactly one saved event after release |

Each `--reconnect` run reports nearest-rank p50, p95 and maximum for 40 sequential scan/list pairs after two warmups, excluding seeding and migration. Report each run separately. The single lock probe per run deliberately holds `BEGIN IMMEDIATE` until the next turn. A synchronous writer can prevent that turn until SQLite times out. `LockTimeout` with zero saved events is a measured miss, even if the diagnostic exits successfully. Never run this probe against a user's database. These targets guide investigation, not wall-clock assertions in CI.

Use `--reactive` to measure work per update. Use a disposable checkout of the base with its own installed dependencies. From the head checkout, copy only the probe with `cp apps/server/scripts/benchmark-workspace.ts "$BASE/apps/server/scripts/benchmark-workspace.ts"`, where `BASE` is the absolute path to that checkout. Run `bun apps/server/scripts/benchmark-workspace.ts --reactive` from each root. Confirm that both runs print `warm`, `unrelated` and `readSequence` for concurrency 1 and 10, plus `idle` and `append`. Older scripts can silently run the default benchmark instead.

Compare 100 batches of one or ten simultaneous list reads with no write, an unrelated external insert, and an external change to the first thread's read sequence. Each returned list must match the expected status. Compare `workerRequests` by kind, not just time. A `WorkspaceSnapshot` request now carries the last stamp, instead of sending separate `Values` requests for validation. Count responses carrying list data with `fullSnapshots`. Aim for one validation per warm batch, no full fetches for unrelated writes, and one full fetch per changed batch. Neither counter measures SQL statements.

The idle scenario drives the shared workspace watcher for five simulated minutes. Compare `workerRequests.WorkspaceSnapshot` after the initial pull. Expect five safety checks for a settled monitored workspace, no new frames and no full fetches. The scenario uses the real settled-state check but does not subscribe to worker notices. Only the simulated server clock drives safety reads, regardless of wall-clock time. It does not measure real-time battery use or all server maintenance.

Run `bun apps/server/scripts/benchmark-idle-monitor.ts` separately. It uses two list subscribers, one task listener and a real SQLite worker clock. After the initial sample and its refresh, a second database connection renames a thread and then opens a task. The probe checks both lists, verifies the task projection, rejects a task wake for the unrelated writes and checks that the pool sends one enable command and one disable command. The commands do not prove that the worker timer stopped. `workspaceMs` runs from the external update through delivery to both subscribers. `taskMs` runs from insertion through the confirmed task read. Each can include the five-second sampling interval.

For the reactive benchmark, `workspaceMs` ends at the decoded list; `readCpuMs` covers each batch of reads, excluding external writes and assertions. `cpuMs` covers the scenario, and `memoryBytes` samples process RSS and heap before and after, not peak usage. The final `appendMs` sample measures 100 sequential writes through receipt and checks the final history independently. Compare write tails as well as read gains.

For the [browser](../ARCHITECTURE.md#workspace-streaming), also exercise a 30-second interruption on a disposable workspace. Open two conversations, interrupt the transport, switch between the already loaded conversations and type a new draft. Restore the transport after a change on the server. Check for zero blank transitions on the loaded views, zero lost edits and zero false send confirmations. Compare the recovered history to an uninterrupted client, including message order and duplicates. Record input to first visible feedback separately from transport restoration to the first correct snapshot. This is a manual acceptance target, not covered by the SQLite probe.

### Measure workspace watch traffic

Run from the repository root with no live server or provider:

```sh
bun apps/server/scripts/benchmark-workspace-sync.ts --smoke
bun apps/server/scripts/benchmark-workspace-sync.ts
bun apps/server/scripts/benchmark-workspace-sync.ts --incremental
```

Each JSON line covers one disposable SQLite workspace (500 or 2,000 idle threads). The benchmark uses the database workers, workspace reader and shared watcher. It records the initial subscription, 100 sequential renames of one thread with an interactive hint, then 20 resubscriptions after renaming that thread while unsubscribed and 20 more without a write. Smoke uses three updates and two resubscriptions of each kind per size. Each pull must yield one frame; the decoded list must have the expected size, title and one changed thread after each rename or zero changes on an idle reconnect.

- Compare `initial.bytes` and raw initial timings for the first subscription. Only repeated phases report `totalBytes`, `bytesPerFrame` and latency percentiles. Compare `fullSnapshots`, `transmittedThreads` and `changedThreads` across all phases. Counts are totals. Changes compare rows by ID and value, including additions and removals. All initial rows are additions. Bytes are schema-encoded JSON in UTF-8, without RPC envelopes, socket framing or compression.
- `observedMs` starts at hint publication after commit, or before subscribing for initial and recovery reads. It ends at the watcher pull, including real pacing. `serializeMs` covers schema encoding, JSON and UTF-8. In both modes, `decodeMs` includes UTF-8 and JSON decoding, schema validation and reconciliation with the held list. `throughDecodeMs` ends before fixture checks. Recovery measures a fresh subscription, not outage detection, retry backoff, network or browser paint.
- Compare nearest-rank p50/p95/p99 and max on the same machine, Bun version and load. Smoke checks correctness, not tails. Compare legacy and `--incremental` on the same checkout. The probe counts the wire frame before reconciling it with the held list. The `recovery` and `unchanged` phases include cursor validation and checksum verification for incremental recovery. Expect one replacement per offline rename and zero transmitted rows on an unchanged resume. Compare both bytes and latency: proofs can increase time on local connections even when no rows cross the socket.

In the browser, `workspace.disconnected` log annotations count `fullSnapshots`, `receivedRows` and applied `deltas` since subscription or the previous outage. `workspace.recovered` reports `recoveryRows` on the first fresh list. These counts exclude the locally retained list and require no payload logging or reserialization.

### Measure reader contention

Run `bun apps/server/scripts/benchmark-reader-admission.ts` on each checkout with the same Bun version and machine load. Copy just the script to a base without the probe. It creates a disposable SQLite database, pins one reader and holds the other until 32 filtered task queries of 128 IDs and one single-thread SQL lookup have queued. It repeats the burst 50 times and validates every reply.

Compare `tasksAhead` (task requests posted before the lookup), `waitMs` (from starting to release the second reader to posting the lookup), `roundTripMs` (lookup dispatch through consumption), and `totalMs` (release through the entire burst). This isolates admission policy. It does not measure browser feedback, a full thread open or end-to-end command latency.

### Measure slow workspace consumers

Use a disposable base checkout with its own installed dependencies. From the head root, copy only the probe with `cp apps/server/scripts/benchmark-workspace-pressure.ts "$BASE/apps/server/scripts/benchmark-workspace-pressure.ts"`, where `BASE` is the absolute path to that checkout. Run `bun apps/server/scripts/benchmark-workspace-pressure.ts` from each checkout's root against its own code and dependencies. The probe opens ten loopback WebSockets using the browser watch service and a disposable three-thread server. After the initial lists, one client consumes every rename and nine stop pulling. The probe makes 24 sequential renames, waiting for the active client to observe each title before starting the next. It then resumes the nine consumers together. Each value in `deliveries` counts the updates that client had to consume to match the active client's final workspace. A reconnect or failure to converge fails the probe. This measures buffered work, not heap size, browser paint or network latency.

## Verify

The summary names a window that covers the time of the problem, and the record count is above zero. A server that ran at least 30 seconds has at least one vitals sample.

## Back out

Reading the trace changes nothing. To discard it, stop the server and remove `threads.sqlite.trace.ndjson`, `threads.sqlite.trace.ndjson.1`, `threads.sqlite.trace.ndjson.recoveries` and `threads.sqlite.trace.ndjson.recoveries.1`. The server creates a new file on its next record.

## If it fails

| Symptom | Cause | Action |
| --- | --- | --- |
| `No trace records in <file>.` | The server for that database never ran with tracing, or `HARNESS_DATABASE` names another database | Check the path that the message names against the server that you ask about |
| `unreadable lines skipped` | A crash cut the last line, or a newer server wrote a record shape that this CLI does not know | Use a CLI from the same checkout as the server |
| A command process you expected is missing | The process still runs, so its span has not ended | Look for its PID in the `command` children of the latest vitals |
| `Could not write the server trace.` in the server log | The disk is full or the directory is not writable | Free space on the database volume. The server keeps running and drops records until a write succeeds |
| Many SQLite `Failed to execute statement` test failures | The disk is full, not the code | Check `Disk free` in the summary and `df -h` before you debug the tests |
