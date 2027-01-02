# Read the server trace

Use this when Harness or the machine feels slow, a disk fills, or tests fail in ways that look like code failures, and you need to know which thread, tool call, model response, or command process used the time, CPU, and memory.
`harness server` writes the trace. [ADR-0051](../adr/0051-trace-the-local-server-to-a-file.md) describes the records and their limits.

## Before you start

- The trace belongs to the database of the server you ask about. Set `HARNESS_DATABASE` to that database when it is not `~/.harness/threads.sqlite`.
- Only the user who runs the server can read the trace file.
- The trace holds thread IDs, tool call IDs, and SQL statement text. Traces from older versions also hold command text and working directories. Do not paste it into a public issue without reading it first.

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
   - **Command processes by CPU time** and **by peak RSS** name the exit code or signal, the thread, and the tool call. The command itself is in that call in the thread's history. CPU time includes the descendants that the command waited for. Peak RSS is the largest single process in the tree.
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

## Find why a thread request failed

A request that the server closes because it could not place or deliver it leaves one `ThreadRequest.failed` span with the request ID, the sender in `threadId`, the target and the reason code:

```sh
trace="${HARNESS_DATABASE:-$HOME/.harness/threads.sqlite}.trace.ndjson"
jq -c 'select(.name == "ThreadRequest.failed") | {startedAt, attributes}' "$trace"
```

A request whose recipient accepted it and then failed also closes as `failed`, but has no span and no reason. Read the run of the recipient thread instead.

A start that the server refused at the call has no request and no span. Its reason is in the tool result of the sending thread.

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

Use `--reactive` to measure work per update. Use a disposable checkout of the base with its own installed dependencies. From the head checkout, copy the probe and its sampler with `cp apps/server/scripts/benchmark-workspace.ts apps/server/scripts/benchmark-memory.ts "$BASE/apps/server/scripts/"`, where `BASE` is the absolute path to that checkout. If the base has no `packages/agent-loop/src/workspace-catalog.fixture.ts`, copy that file to the same place, because the probe imports it. Run `bun apps/server/scripts/benchmark-workspace.ts --reactive` from each root. Confirm that both runs print `warm`, `unrelated` and `readSequence` for concurrency 1 and 10, plus `idle` and `append`. Older scripts can silently run the default benchmark instead.

Compare 100 batches of one or ten simultaneous list reads with no write, an unrelated external insert, and an external change to the first thread's read sequence. Each returned list must match the expected status. Compare `workerRequests` by kind, not just time. A `WorkspaceSnapshot` request now carries the last stamp, instead of sending separate `Values` requests for validation. Count responses carrying list data with `fullSnapshots`. Aim for one validation per warm batch, no full fetches for unrelated writes, and one full fetch per changed batch. Neither counter measures SQL statements.

The idle scenario drives the shared workspace watcher for five simulated minutes. Compare `workerRequests.WorkspaceSnapshot` after the initial pull. Expect five safety checks for a settled monitored workspace, no new frames and no full fetches. The scenario uses the real settled-state check but does not subscribe to worker notices. Only the simulated server clock drives safety reads, regardless of wall-clock time. It does not measure real-time battery use or all server maintenance.

Run `bun apps/server/scripts/benchmark-idle-monitor.ts` separately. It uses two list subscribers, one task listener and a real SQLite worker clock. After the initial sample and its refresh, a second database connection renames a thread and then opens a task. The probe checks both lists, verifies the task projection, rejects a task wake for the unrelated writes and checks that the pool sends one enable command and one disable command. The commands do not prove that the worker timer stopped. `workspaceMs` runs from the external update through delivery to both subscribers. `taskMs` runs from insertion through the confirmed task read. Each can include the five-second sampling interval.

For the reactive benchmark, `workspaceMs` ends at the decoded list. `readCpuMs` covers each batch of reads, excluding external writes and assertions. `cpuMs` covers the scenario. `memoryBytes` samples [process memory](#compare-process-memory) and heap before and after in bytes. The final `appendMs` sample measures 100 sequential writes through receipt and checks the final history independently. Compare write tails as well as read gains.

For the [browser](../ARCHITECTURE.md#workspace-streaming), also exercise a 30-second interruption on a disposable workspace. Open two conversations, interrupt the transport, switch between the already loaded conversations and type a new draft. Restore the transport after a change on the server. Check for zero blank transitions on the loaded views, zero lost edits and zero false send confirmations. Compare the recovered history to an uninterrupted client, including message order and duplicates. Record input to first visible feedback separately from transport restoration to the first correct snapshot. This is a manual acceptance target, not covered by the SQLite probe.

### Compare process memory

The workspace, thread history, agent loop and submission benchmarks keep the existing RSS field names. Check `memoryMetric` (`memory_metric` in the agent loop) before comparing them. [Bun](https://bun.com/reference/bun/jsc/memoryUsage) reports resident set size (`rss`) on Linux and Windows. On macOS, `phys_footprint` includes compressed memory and excludes clean file-backed pages. For resident size on macOS, run the executable under `/usr/bin/time -l` and record `maximum resident set size` separately from `peak memory footprint`.

Each peak covers the process from launch through that sample, including setup and earlier phases. Use a fresh process for independent peak comparisons. Heap size covers JavaScript objects and can change independently of process memory.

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

Use a disposable base checkout with its own installed dependencies. Set `BASE` to its absolute path. From the head root, copy the probe and its shared client together:

```sh
cp apps/server/scripts/benchmark-workspace-pressure.ts apps/server/scripts/benchmark-workspace-client.ts "$BASE/apps/server/scripts/"
```

Run `bun apps/server/scripts/benchmark-workspace-pressure.ts` from each checkout's root against its own code and dependencies. The probe opens ten loopback WebSockets using the browser watch service and a disposable three-thread server. After the initial lists, one client consumes every rename and nine stop pulling. The probe makes 24 sequential renames, waiting for the active client to observe each title before starting the next. It then resumes the nine consumers together. Each value in `deliveries` counts the updates that client had to consume to match the active client's final workspace. A reconnect or failure to converge fails the probe. This measures buffered work, not heap size, browser paint or network latency.

### Measure thread history reads

Run from the repository root with no live server or provider:

```sh
bun apps/server/scripts/benchmark-thread-history.ts
bun apps/server/scripts/benchmark-thread-history.ts --phases saturation,tabs
bun apps/server/scripts/benchmark-thread-history.ts --phases reads,memory,agents --sizes 2000 \
  --agents 2 --turns 5 --from ~/.harness/threads.sqlite --thread THREAD_ID --thread THREAD_ID
```

The [benchmark](../../../apps/server/scripts/benchmark-thread-history.ts) seeds a disposable WAL database with synthetic threads of about 1.7 KB per event. `--from` opens another database read-only and copies the named threads into the disposable one, preserving compressed results. For a closed, checkpointed snapshot with no WAL, use `--from 'file:/absolute/path/to/snapshot.sqlite?immutable=1'`. Use a regular path for a database with an active writer or WAL. `--phases` selects any of `reads`, `memory`, `agents`, `saturation`, `tabs` and `triggers`, and seeds only the threads they use. The benchmark uses the database workers, `ThreadStore`, the workspace reader and the thread watcher of the local server. Allow 1 GiB of free space.

- `reads` uses three copies of each size (2,000, 8,000 and 16,000 events by default). It compares a full read without the cache through the same reader pool (`plainMs`) with the first cached read of each copy (`coldMs`), an unchanged read (`warmMs`), a read after one turn of 13 events in four commits (`afterTurnMs`) and a read after an external update (`afterExternalWriteMs`). `readThreadUnheldMs` measures the thread detail before any agent read, and `readThreadHeldMs` after the cache holds the history.
- `memory` reports heap growth after a forced garbage collection as each size enters the cache. `memory-budget` reads every copy and shows the heap under the retention limit.
- `agents` runs concurrent agents. Each turn commits 13 events in four batches, with six reads of its own thread and one read of the next agent's thread, as a coordinator reads a worker. Every seventh turn, an external connection edits an old event. `plain` reads without the cache, `cached` reads through the store, and `verified` also compares the cached and plain histories after every turn. Every mode compares all histories at the end, and any difference stops the benchmark.
- `saturation` seeds nine agent threads and one interface thread of 4,500 events each (`--saturation-events`). Eight agent threads fit the retention limit. With nine, a displaced view can still serve a tail read until the garbage collector reclaims it. Each scenario starts a new cache, loads its agents, then runs six rounds (`--saturation-rounds`). A round reads the interface thread once, then appends to each agent thread and reads it. `agentReads.reused` counts agent reads that sent no full load. `peek` reads the interface thread as a detail outside a subscription does, `admit` reads it as an agent does, and `none` skips it. `below-budget-admitting` keeps seven agents and the interface thread within the limit. `at-budget-peeking` and `at-budget-admitting` add an eighth agent. `above-budget-agents` runs nine agents without the interface. `plainReadMs` and `plainCpuMsPerRead` measure a full read of one such thread without the cache, for comparison.
- `tabs` watches one 8,000-event thread (`--tab-events`) from 1, 4 and 8 subscribers (`--tabs`) for five seconds (`--tab-seconds`). Every scenario starts from a separate copy of the same history. Each subscriber runs the thread watcher as a browser tab does. An agent commits one of the four batches of a turn every 100 ms and reads its history after each. `held` reads through the store, so the cache holds the thread. In `unheld`, the agent reads the full history each time. The subscribers can share the detail history until the last tab closes. `readThreadCalls`, `readThreadPerSecond` and `readThreadMs` measure completed detail reads by the workspace reader. `tabReadWaitMs` measures each subscriber's wait, including time in the shared queue. Four tabs sharing one read contribute one read and four waits. `frameLagMs` counts one sample per commit per tab, from acknowledgment to the first detail that covers the commit. A single frame can cover several commits. A detail already visible at acknowledgment has zero remaining wait. The benchmark waits up to ten seconds for the final details and fails if a tab falls behind. `interfaceStatements` and `agentStatements` count full history reads (`full`), cache loads (`load`) and reads of new rows (`tail`) during the measured window. Add `full` and `load` for complete reads. The first detail on each tab precedes this window.
- `triggers` measures a commit of 13 events and the deletion of a 3,900-event thread on a raw connection with every production trigger, with and without the history revision triggers.

Compare the same machine, Bun version and load. Run twice without other builds. Keep the JSON and machine conditions in the issue or pull request, not the repository. `heapUsed` after `Bun.gc(true)` measures retained objects. Each heap sample first reads a 20-event thread, because the last worker reply stays reachable until the next request. `rssMB` and `peakRssMB` report [current and peak process memory](#compare-process-memory) in MiB at that point. `cpuMs` includes the database worker threads.

### Compare event storage formats

Run the [storage benchmark](../../../apps/server/scripts/benchmark-event-storage.ts) with no other builds running.

```sh
bun apps/server/scripts/benchmark-event-storage.ts --turns 96 --rounds 9
bun apps/server/scripts/benchmark-event-storage.ts --histories history,small --turns 4 --rounds 1
```

Use `history` for the existing thread workload and `small` for short messages. Compare `repeat` and `distinct` for repeated and unique 24 KiB tool replies. To supply a controlled workload, use `--fixture path.json` or `--fixture -` for stdin. Provide a nonempty JSON array of objects with a numeric `turn` and a nonempty `events` array of current `ThreadEventData` values. Each object represents one transaction. The benchmark assigns sequences and timestamps and creates a disposable database per sample.

Compare `inline-json` (the original four-column layout) and `outputs-zstd` (the server's append function). The [server](../adr/0089-compress-large-tool-results.md) compresses eligible completed text replies of at least 1 KiB when the frame and metadata together save space. The benchmark checks receipts, complete and partial reads, selected SQL fields, workspace state and SQLite integrity.

Read one JSON line per workload. The benchmark warms each format once and rotates execution order. Compare `appendMs` through commit and `checkpointMs` separately. Automatic checkpoints stay off so `walBytes` measures the accumulated WAL before truncation. `databaseBytes` includes schema and indexes after the checkpoint. Neither metric counts physical SSD writes.

For `outputs-zstd`, [each batch](../../../apps/server/scripts/event-storage.ts) calls the local SQLite writer directly. `commitUs` times the whole append through commit, not just the SQL `COMMIT`. The benchmark checks the returned event sequences and timestamps outside that interval. The workload fixes `transactions` in advance. Use the [agent loop](#measure-the-agent-loop-as-a-thread-grows) to measure how often concurrent threads actually share a transaction.

Compare `firstReadMs` after reopening SQLite with `replayMs` for a warm full read, `tailUs` for up to eight recent events and `pointUs` for one event. Reads include decoding and schema validation. They exclude worker messaging, history retention and UI rendering. The OS page cache stays warm. A fresh reader process measures changes in heap and process memory after garbage collection with the decoded rows retained. `peakMiB` includes process startup.

### Compare run checkpoints

Run the paired benchmark from the repository root.

```sh
bun apps/server/scripts/benchmark-memory-replay.ts --turns 128 --keep 8 --rounds 40 --restarts 12
bun apps/server/scripts/benchmark-memory-replay.ts --history distinct --turns 64 --keep 8 --suffix 8
```

The script commits the synthetic workload through the server database workers and inserts a compaction that keeps the last `--keep` turns. It saves a run checkpoint and appends `--suffix` complete turns and the next user message. It copies the closed database and clears the copy's checkpoint. The events and timestamps stay identical. Both readers produce the same reduced history. The script checks the SQL paths and compares fingerprints of the retained events, materialized context, messages, run status, pending inputs, questions, calls, open commands and recovery work.

`interleaved` alternates the order of the two reads after seven warmup pairs. Each read creates an empty history cache on existing workers. `isolated` uses a new Bun process per read and alternates the order across pairs. Both time `readForRun` through projection, excluding startup, migrations, connection setup and result checks. The OS page cache can stay warm. `warmMs` measures the same cache at the tip. `suffixMs` measures the existing cache with new work. Report the median, p95, paired wins and CPU time together. `speedup` divides the two latency medians. `pairedSavingsMs` subtracts the checkpoint time from the replay time within each pair. A positive value favors the checkpoint. Check both when host load varies.

Heap and process footprint deltas use forced garbage collection with the read result still reachable. Process memory can decrease during a trial. `snapshotMs` measures the explicit checkpoint write. File sizes after WAL truncation and WAL lengths before truncation describe SQLite storage. They cannot measure physical SSD writes.

### Compare thread frames

Run `bun apps/server/scripts/benchmark-thread-patch.ts` to compare full `Detail` frames with `Patch` frames. Both sides replay the last 240 events of a synthetic thread with 340 and 12,800 events. The benchmark checks the timeline after each frame against a full projection. It alternates the order of the sides and reports the median of six rounds after two warmups. Server time covers projection, diff and encoding. Client time covers decoding and patching, without rendering. The command fails if the long thread gains less than 20 times in bytes, 2 times in server time or 5 times in client time.

### Measure the agent loop as a thread grows

Run from the repository root with no live server or provider:

```sh
bun apps/server/scripts/benchmark-agent-loop.ts --tool code-mode --snapshot-dir "$SNAPSHOTS"
bun apps/server/scripts/benchmark-agent-loop.ts --tool simulated --snapshot-dir "$SNAPSHOTS"
bun apps/server/scripts/benchmark-agent-loop.ts --tool code-mode \
  --resume "$SNAPSHOTS/agent-loop-code-mode-3200.sqlite" --turns 41
```

The [benchmark](../../../apps/server/scripts/benchmark-agent-loop.ts) drives one thread through the agent loop as the local server does. It uses the database workers, the SQLite `ThreadStore`, the resident thread catalog, the thread environment of the server and the runtime tools in a temporary directory. Each turn acquires ownership through the same [authority](../../../packages/thread-runtime/src/thread-authority.ts) as the server, builds the thread runtime and tracks the server attempt for one prompt. A scripted Codex model answers in the process. It serializes each request with the Codex request builder and counts a quarter of the bytes as input tokens against a 200,000-token window, so compaction runs as it would with that window. Each turn sends a 200-byte prompt. The model calls `exec` to read a 1,200-byte project file, then answers in 300 bytes.

- `--tool code-mode` runs the real `exec` tool, a QuickJS cell worker and the nested `read`.
- `--tool simulated` keeps the `exec` definition, the tool pipeline and the result text, but returns the text without a cell or file access. It writes 9 events per turn instead of 13. Compare it with code mode to separate code mode cost from loop cost.
- `--cell-worker bundled` starts every cell worker from a bundle built once per run in the run's temporary directory, with the `Bun.build` options from [server-bundle.ts](../../../apps/desktop/scripts/server-bundle.ts). The default `source` starts workers from `packages/agent-loop/src/cell-worker.ts`, as the dev server does. A worker loaded from source spends about 40 ms more in `tool_phases_ms["CellStarted>nested_start"]`, which hides the costs that grow with the thread. Use `bundled` to exclude that load time. The packaged desktop runs compiled workers, so [compile the benchmark](#measure-concurrent-threads-on-one-server-database) to measure that form. Compare runs only with the same `cell_worker` value. With `--tool simulated` the flag changes nothing, because no cell starts.
- `--turns` defaults to 6,400. `--checkpoints` defaults to 100, 200, 400, 800, 1,600, 3,200 and 6,400 turns, and the last turn always reports.
- `--snapshot-dir` checkpoints the WAL and copies the database at each checkpoint. `--resume` continues a copy for `--turns` more turns, so another checkout can measure a long thread without building it. The first resumed turn reports separately as `resume_first_turn`.
- `--tabs N` watches the thread from N subscribers with the thread watcher of the server and timeline patches. Each checkpoint waits for every tab to show the last event. The line adds `detail_reads`, `detail_read_ms` since the previous checkpoint and `detail_statements`. `first_event_replaced` and `last_event_replaced` count detail reads that returned a new object for an event of the previous read. Compare runs only with the same `--tabs` value.

Each checkpoint prints one JSON line summarizing the last 20 turns (`--window`). `turn_ms` runs from submission to the end of the attempt. Turn checkpoints and concurrent batches report the mean and nearest-rank p50, p95 and p99 for `turn_ms` and each interval in `latency_ms`. With fewer than 100 turns, p99 is the maximum.

The benchmark subtracts marks within each turn before summarizing the window. `latency_ms.queued` and `latency_ms.accepted` run from `submit` until the observer receives `InputQueued` and `InputAccepted`, respectively. `latency_ms.first_request` runs from the same start to the first scripted provider request. These intervals overlap. Only single-call turns report `latency_ms.second_gap`, from observation of the outer `ToolCallFinished` to the second provider request. These are server observations, not SQLite commit or browser paint times. Do not add or subtract percentiles.

`cpu_ms_per_turn` includes the cell and database worker threads. `phases_ms` gives the mean time between consecutive marks in the order they happened, and the tool starts before the first response ends. `tool_phases_ms` splits the code mode call into cell start, nested read and cell end. `provider_ms_per_turn` is the scripted model's request serialization, which `turn_ms` includes. `compactions` and `events` count the whole thread. `heap_used_mb`, `rss_mb` and `process_peak_rss_mb` report heap and [process memory](#compare-process-memory) in MiB after `Bun.gc(true)`. `db_bytes` and `wal_bytes` are file sizes before any snapshot. `agent_statements` counts history statements outside the tabs since the start. Add `load` and `full` for complete reads. `tail` counts incremental read statements, including checks with no new payloads.

`admission_phases_ms` breaks down the first two intervals of `phases_ms`. Do not add the two sets of times. The [attempt](../../../apps/server/scripts/agent-loop-runtime.ts) acquires thread ownership (`thread_locked`), reads the catalog (`thread_loaded`), checks the directory and builds the runtime (`runtime_ready`), then begins tracking activity (`run_tracked`). The last interval through `InputQueued` includes the input receipt lookup and submission. When another revision reads the receipt earlier, compare the entire interval from `submit` to `InputQueued`, not just runtime setup. This measures an attempt, not the client RPC or its queue.

`admission_statements` counts catalog and input receipt queries, including misses, outside the tabs. `receipt` counts standalone indexed lookups. `receipt_absence_probes` and `receipt_resident_probes` count attempts combined with the journal coverage query, not hits. A failed probe can also produce a standalone lookup. Like `agent_statements`, it counts since the start at checkpoints and resets for each concurrent batch. These are logical SQL statements, not worker round trips. An answer from a complete resident history adds no receipt SQL. The agent loop uses the same resident database workers as the server. The history benchmark that writes through a separate SQLite connection uses durable reads.

`reader_query_round_trips` counts reader replies of type `Query` or `Lookups`, including tab traffic. `reader_query_statements` counts each lookup in a batch separately. Neither metric covers writer operations, other reader protocols or top-level errors. `history_tail_checks` counts result sets with a history boundary row. `history_tail_payload_rows` counts the additional rows in those results, not the boundary itself. Both count from process start at checkpoints (including any tabs), or within the reported batch for concurrent runs. They exclude full loads and canonical payloads returned with committed appends. Zero payload rows does not mean zero SQL queries or zero worker traffic. The scripted provider does not report live quota changes. A quota update on a live server requires fresh SQLite validation before the next resident read.

`request_digest` chains a SHA-256 over the serialized body of every model request so far, and `digested_requests` counts them. Compare timings only when these match. Even with the same snapshot, different tool definitions can change the request.

At `call_checkpoint` N, the digest includes requests through call N. Timing stops as request N+1 enters the provider, before that request is serialized and hashed. When comparing call timings across revisions, also check the matching turn checkpoint digest to cover the next request, including the final answer request.

The [scripted provider](../../../apps/server/scripts/agent-loop-workload.ts) uses the checkout's Codex request builder. With one tool call, the benchmark times serialization but hashes the two request bodies after the turn, before the next turn or the checkpoint memory sample. Concurrent batch wall time and CPU still include hashing between turns. With multiple calls, the benchmark hashes each completed request between call samples, even without a checkpoint. This bounds retained bodies and keeps hashing out of `call_ms` and `cpu_ms_per_call`, but not out of the enclosing turn.

To compare append commits, run the same commands on both checkouts. These fresh runs leave one initial turn per thread out of the final window:

```sh
bun apps/server/scripts/benchmark-agent-loop.ts --tool simulated --turns 21 --window 20
bun apps/server/scripts/benchmark-agent-loop.ts --tool simulated --threads 8 --turns 20
```

Compare `checkpoint` with `checkpoint` and `warm` with `warm` across revisions. Check the request digests, `window` and `committed_events` before comparing `append_commits`. The [counter](../../../apps/server/scripts/agent-loop-database.ts) observes existing writer replies in memory. Each [Append reply](../../../packages/agent-loop/src/database-worker-append.ts) with at least one committed event represents one SQLite commit, even when [several threads share it](../adr/0082-group-waiting-event-appends.md). Each successful receipt counts one event. Rejected or superseded members, setup, checkpoint writes and unrelated SQL do not count. The benchmark stops if receipt and observed event counts disagree for a turn or concurrent batch.

`events_per_commit` divides `committed_events` by `append_commits`; `commits_per_turn` divides `append_commits` by `window`. Both use totals for the same turns as `turn_ms`, not the whole thread's `events` or an average of ratios. The first resumed turn appears in `resume_first_turn` and leaves the main window once another turn is available. Rolling checkpoints can overlap. Do not sum them. With multiple calls per run, use the turn checkpoint for commits, not `call_checkpoint`.

To measure how one run grows, add `--calls-per-run`:

```sh
bun apps/server/scripts/benchmark-agent-loop.ts --tool simulated --turns 1 --calls-per-run 3200
bun apps/server/scripts/benchmark-agent-loop.ts --tool code-mode --cell-worker bundled \
  --resume "$SNAPSHOTS/agent-loop-code-mode-6400.sqlite" --turns 1 --calls-per-run 800
```

With `--calls-per-run N`, each turn is still one prompt and one run. The model calls `exec` N times in a row, then answers once, so a turn makes N+1 model requests. Each call reads the same 1,200-byte file, or returns the same text in simulated mode. The default of 1 keeps the short turns described above. About 400 calls fill a fresh thread to the compaction trigger, so a run of 800 or more calls compacts during the run.

Each call checkpoint prints one `call_checkpoint` line, averaged over the last 20 calls of the run (`--window`). `--call-checkpoints` defaults to 50, 100, 200, 400, 800, 1,600 and 3,200 calls, capped at N, and the last call always reports. `call_ms` runs from the start of one model request to the start of the next. It covers the tool call response, the tool, its result and building the next request, including any compaction. `cpu_ms_per_call` covers the same interval and includes the worker threads. `phases_ms` splits the call at the response end, the tool start and finish and any `HistoryCompacted`. `max_input_tokens` is the estimate of the request that started each call. `run_events` and `run_compactions` count the current run, and `events` and `compactions` count the whole thread.

The call checkpoint runs `Bun.gc(true)` between two calls, so `heap_used_mb` and `rss_mb` reflect the live state of the run. The pause is left out of both calls but stays in the turn's `turn_ms`. With N above 1, the turn line reports all calls as `request_1>request_{N+1}` and leaves `tool_phases_ms` empty. `calls_per_run` appears on every line. A run that pauses, fails a tool call, ends with a failure, overflows the window, misses a tool result or returns different tool text ends at the next request and stops the benchmark with the turn and call numbers. `--snapshot-dir` still saves after each turn and adds `-calls-N` to the file name. Compare call lines only between runs with the same `calls_per_run`, `cell_worker` and starting snapshot.

A turn that pauses, fails a tool call, ends with a failure, overflows the window, sends a request count other than two, or returns different tool text stops the benchmark with the turn number. Compare checkouts from the same snapshot, on the same machine, Bun version and load, without other builds, and run each twice.

Keep each checkout's own benchmark entry point, worker setup, thread lookup and runtime. Copying the whole benchmark to a durable base would import resident APIs that the base does not have. Match the inputs, event boundaries and windows. Compare append counts only when both writers return one grouped `Append` reply per transaction with a receipt for each committed event.

To align just the read counters with a base that already measures reader replies, set `BASE` to a disposable checkout with its own dependencies. From the head checkout run:

```sh
cp apps/server/scripts/agent-loop-counter.ts apps/server/scripts/history-statement-counter.ts "$BASE/apps/server/scripts/"
```

In the base's `apps/server/scripts/benchmark-agent-loop.ts`, move only `makeAppendCounter` out of the `./agent-loop-database.ts` import and import it from `./agent-loop-counter.ts` instead. Leave `agentLoopWorkers` and `saveSnapshot` in the original import. If the base already imports the counter separately, no edit is needed. Do not copy production modules.

Run `bun apps/server/scripts/benchmark-agent-loop.ts --tool simulated --turns 1` in both checkouts. Check for `start` and a `checkpoint` with positive `append_commits`, `committed_events` and `reader_query_round_trips`. If the base does not observe the same worker replies, do not compare its counters.

`event_triggers` lists the triggers active after the store opens and runs migrations. A newer snapshot carries the history revision triggers. Before you resume it on a checkout without the history cache, drop the `history_revision_*` triggers and the `thread_history_revisions` table from a copy. A snapshot checkpoint truncates the WAL, so compare WAL sizes only between runs that both use or both skip `--snapshot-dir`. To find the code that grows with the history, add `--cpu-prof-md` after `bun` on a resumed run. Keep the JSON and machine conditions in the issue or pull request, not the repository.

### Measure a cold resume after 3,000 or more turns

Build a single-thread snapshot once. Run the second command in a fresh process for each sample, using the same snapshot on both checkouts.

```sh
SNAPSHOTS=$(mktemp -d)
bun apps/server/scripts/benchmark-agent-loop.ts --tool simulated \
  --turns 3200 --checkpoints 3200 --snapshot-dir "$SNAPSHOTS"
bun apps/server/scripts/benchmark-agent-loop.ts --tool simulated \
  --cold-resume "$SNAPSHOTS/agent-loop-simulated-3200.sqlite"
```

`--cold-resume` checks for at least 3,000 successful turns in the copied database, not just in its name. Failed runs retain their turn numbers but do not count toward the minimum. It accepts only `--tool` and `--cell-worker` alongside the snapshot path. For real cells, use `--tool code-mode` in both commands and the corresponding `agent-loop-code-mode-3200.sqlite` file.

Check `saved_turns` in `start`. The single `cold_resume` line measures turn 3,201 alone (`window: 1`, `run_turns: 1`). Compare `resume_first_turn.turn_ms`, `agent_statements` and `history_tail_payload_rows` with matching request digests. The process has no in-memory history or warm cell worker. Saved checkpoints stay available. Timing starts at submission, after process startup, snapshot copying and database setup. The OS file cache may be warm. Use separate processes for a latency distribution, not the percentiles of one turn.

### Measure concurrent threads on one server database

Use a checkpointed snapshot from the agent loop benchmark. Start with a small group and repeat on both checkouts with the same snapshot, tool definitions, worker build and number of turns.

```sh
bun apps/server/scripts/benchmark-agent-loop.ts --tool code-mode --cell-worker bundled \
  --resume "$SNAPSHOTS/agent-loop-code-mode-1600.sqlite" --threads 8 --turns 10
```

To compare the same workload with ahead-of-time compilation, build from the same checkout. Run the executable without `--cell-worker`. Both workers and QuickJS travel with the executable. Record the build commit separately since the executable runs without Git.

```sh
bun compile apps/server/scripts/benchmark-agent-loop.ts \
  packages/agent-loop/src/database-worker.ts packages/agent-loop/src/cell-worker.ts \
  --root=. --asset=packages/agent-loop/node_modules/quickjs-wasi/quickjs.wasm \
  --outfile=apps/server/dist/benchmark-agent-loop
apps/server/dist/benchmark-agent-loop --tool code-mode \
  --resume "$SNAPSHOTS/agent-loop-code-mode-1600.sqlite" --threads 8 --turns 10
```

The [concurrent workload](../../../apps/server/scripts/agent-loop-concurrency.ts) uses separate working directories and one temporary database. Omit `--resume` to start with empty threads. With a single-thread snapshot, the benchmark copies only the events to the other threads. A saved checkpoint belongs to the source thread alone.

To measure a restart with each thread's own history and checkpoints, first save a group. The initial turn and 999 warm turns produce 1,000 turns per thread. The `warm` line reports the snapshot path. Resume with the same tool and thread count.

```sh
bun apps/server/scripts/benchmark-agent-loop.ts --tool code-mode --cell-worker bundled \
  --threads 8 --turns 999 --snapshot-dir "$SNAPSHOTS"
bun apps/server/scripts/benchmark-agent-loop.ts --tool code-mode --cell-worker bundled \
  --threads 8 --turns 10 --resume "$SNAPSHOTS/agent-loop-code-mode-1000-threads-8.sqlite"
```

The benchmark relocates the working directories in a temporary copy. It checks thread IDs and matching turn, event and compaction counts before measurement. The `start` line reports the thread count in the input snapshot as `saved_threads`. Each actor has a distinct 200-byte prompt and a scripted provider that checks the thread ID and latest prompt on both requests. The benchmark verifies tool results and compares each thread's committed event count with the observed appends.

The `cold` line covers one turn per thread. Its `seed` counts the initial events and their uncompressed JSON bytes across the database. `after_seed` samples memory immediately after setup, before the first turn and without forcing garbage collection. The `warm` line covers `--turns` additional turns per thread. Threads advance independently within each batch. `turn_ms` summarizes individual turns, `turns_per_second` uses the wall time of the batch and `cpu_ms_per_turn` divides process CPU time by completed turns. The benchmark samples `heap_used_mb` and `rss_mb` after collection. Use `process_peak_rss_mb` for [peak process memory](#compare-process-memory) through that batch. All three readings use MiB.

The [append metrics](#measure-the-agent-loop-as-a-thread-grows) cover each batch separately, across all threads. For eight threads and 20 warm turns, `window` is 8 for `cold` and 160 for `warm`. A shared commit counts once, not once per overlapping turn. Scheduling affects which writes share a commit, so report repeated runs separately.

Compare `request_digests` by thread ID and phase before interpreting times. In `history_statements`, `load` counts initial lookups (including empty threads and checkpoint candidates) and reloads from sequence zero. `restore` counts queries for the events referenced by a checkpoint. A rejected checkpoint may require an additional load. `tail` counts reads after a cached sequence. `full` counts direct reads of the saved history. Compare cold results only for the same kind of seed. Use the warm batch to check for repeated loads under pressure. This mode requires an explicit `--turns` and one tool call per turn. Omit checkpoint and window options.

### Measure submissions and active workspace reads

Run the [submission benchmark](../../../apps/server/scripts/benchmark-thread-submissions.ts) from the repository root. It builds a temporary project, a server database with its own workers and the server execution service with the runtime tool definitions. Every input targets a different thread in the same directory. A local provider answers once without invoking tools. The benchmark excludes HTTP, browser rendering, provider network time and thread creation.

```sh
bun apps/server/scripts/benchmark-thread-submissions.ts --threads 64 --concurrency 32
bun apps/server/scripts/benchmark-thread-submissions.ts --threads 64 --concurrency 32 --reads 15
```

Set `--concurrency` to the number of inputs that can wait for a receipt at the same time. Set it equal to `--threads` to submit one burst. Start small and check available memory and file descriptors before increasing the count. Use the same flags, build and machine for both runs.

The report marks the end of the batch with `measurementEnd` set to `counted-runs-idle`. The benchmark observes zero counted runs after all submissions return. Thread ownership and attempts can outlive this boundary. Use this boundary for `settledMs`, `afterReleaseMs`, `turnsPerSecond`, `cpuMs` and `settledBytes`. These measurements cannot establish when another submission can acquire the same thread.

- With zero reads, the provider responds immediately. `submissionMs` measures each call until its receipt. `receiptMs` measures each receipt from the start of the batch. Both report nearest-rank percentiles of accepted inputs. `submittedMs` includes every submit result. Compare `turnsPerSecond` only for complete runs in this mode.
- With positive `--reads`, the provider waits until the benchmark releases all replies together. `active.readyMs` ends after all receipts and provider arrivals. The three read timings cover only the workspace reader. They separate the first read, repeated reads and reads after a change. Before each changed read the writer updates the timestamp of one acceptance event, rotating through the threads. Every read checks membership and status. Each changed read also checks the new timestamp. `active.probes` counts calls to `isLive` during the live reads. It excludes direct membership checks on the running set and comparisons of the activity revision. Earlier builds counted file probes instead. `afterReleaseMs` covers release through idle. `settledMs` includes the entire hold.
- `cpuMs` covers the batch through idle. `initialBytes`, `active.heldBytes` and `settledBytes` include heap usage (`heapUsed`) and [process memory](#compare-process-memory) (`rss` and `peakRss`) in bytes. `finalListMs` and validation of the saved events follow idle.
- A successful run requires a matching receipt, one provider request with the expected latest user message and five ordered events linked to the correct input and run for every thread. If a run exits between receipt and provider arrival, the benchmark releases the other replies and identifies the missing thread. Any rejection skips the active reads, reports counts by reason and sets a failing exit status. Rejected threads must stay idle with no provider requests or events.

For a native comparison, use each checkout's own submission benchmark and worker setup. A durable base does not export the resident worker factory. Compile in both checkouts using the [concurrent workload command](#measure-concurrent-threads-on-one-server-database) with `benchmark-thread-submissions` as the entry point and output name. Pass the flags above to each executable.

### Compare client latency with autonomous execution

From the repository root, run the [node latency benchmark](../../../apps/server/scripts/benchmark-node-latency.ts) on an otherwise idle machine. It needs no provider account, external network or running Harness server. Run the disconnect check separately so it does not compete for resources.

```sh
bun apps/server/scripts/benchmark-node-latency.ts
bun test ./apps/server/src/thread-follow.test.ts
```

The web `WorkspaceClient` submits an input over HTTP while `ThreadWatch` follows the thread over WebSocket. Both use an ephemeral authenticated loopback server in the same Bun process. The server uses its execution service, resident SQLite workers and runtime tools in a temporary project. For every sample a fresh, empty thread gets the same prompt. A [scripted provider](../../../apps/server/scripts/agent-loop-workload.ts) requests eight sequential Code Mode cells, each reading the same 1,200-byte file, checks the results and answers on request nine. The benchmark checks the receipt, saved cells, nested reads, successful run end and final projection sequence.

The local baseline adds no delay (`rttMs: 0`). The other cases add 20, 100 or 200 ms round-trip time. The benchmark delays dispatch and delivery of the HTTP result by half the RTT each. It delays delivery of each decoded thread projection by half the RTT independently, preserving order without charging a round trip per update. There is no delay inside the server, provider, cell or storage paths. After one warm-up per RTT, eight rounds rotate the starting scenario. Each JSON line summarizes one RTT in milliseconds. With eight observations, the upper percentiles reflect the slowest sample.

- `firstUpdateMs`: from client submission to the first projected thread with a positive event sequence. This is server feedback, not optimistic input or a rendered frame.
- `receiptMs`: from the same start to delivery of the matching `SubmitThreadInput` receipt. The update and receipt can arrive in either order.
- `doneMs`: from the same start to the client projection with status `Done`.
- `nodeMs`: independently, from the server's counted execution becoming active until it returns to idle. It excludes preparation before the count starts and does not wait for delivery to the client. Do not add it to the receipt time or subtract it from client time to infer network cost.

Compare the same fields with the same Bun version and machine. The benchmark excludes thread creation, initial subscription, UI rendering and SSH. It models application delivery delay, not bandwidth, backpressure, packet loss or a separate host. Client and server share a scheduler. The [disconnect test](../../../apps/server/src/thread-follow.test.ts) closes the submitting client, releases the provider, checks the committed run before reconnecting and retries the original input without starting a second run.

### Compare model context projections

Before changing a projection that builds model requests, compare two checkouts you trust. The tool imports and runs code from both. From the repository root, prepare a private copy of the base commit and check it against itself first.

```sh
(
  set -eu
  REFERENCE=$(mktemp -d)
  git archive --output="$REFERENCE/base.tar" origin/next
  tar -xf "$REFERENCE/base.tar" -C "$REFERENCE"
  (cd "$REFERENCE" && bun install --frozen-lockfile --ignore-scripts)
  bun apps/server/scripts/compare-model-context.ts --reference "$REFERENCE" --candidate "$REFERENCE" --synthetic all
  bun apps/server/scripts/compare-model-context.ts --reference "$REFERENCE" --synthetic all
  bun apps/server/scripts/compare-model-context.ts --reference "$REFERENCE" \
    --snapshot "$SNAPSHOTS/agent-loop-code-mode-6400.sqlite" \
    --snapshot "$SNAPSHOTS/agent-loop-simulated-1600.sqlite"
  bun apps/server/scripts/compare-model-context.ts --reference "$REFERENCE" \
    --from ~/.harness/threads.sqlite --select 8
)
```

The [comparison](../../../apps/server/scripts/compare-model-context.ts) imports `packages/agent-loop/src` from two checkouts. `--candidate` defaults to the current checkout. The self-check must report zero differences. The checkout running the script supplies the row decoder, tool definitions and benchmark model, even when both targets predate the comparison tools. Both sides receive the same events, tool definitions and file operations. At each point, the tool runs the pure part of the model request: pending input, accepted input, the context, the token estimate, the context of the measured response, the `Trigger` and `Overflow` compaction decisions, the context after the planned compaction, attachment withholding, the account checks and the request messages. Explicit `undefined` properties count as differences. The comparison omits the redundant `toolCallId` of uncollected cell handles because the owner already identifies the call.

- `--snapshot` reads a database written by `benchmark-agent-loop.ts --snapshot-dir`. The tool refuses a snapshot that has a WAL file.
- `--from` opens a server database read-only. Pass `--thread ID` or `--select N`. `--select` scans event tags once and picks threads that cover compactions, questions, workers, cancellations, interrupted cells, images and instructions, then prints the chosen threads with their counts.
- `--synthetic` adds built-in histories for paths that real data rarely reaches: `coordinator-workers`, `queued-inputs`, `code-mode-cells` and `image-attachments`, or `all`. Fixed seeds make every run the same. The reference planner writes their stored compactions, and some stored cuts sit on a note between two items of one response. Without `--snapshot` or `--from`, the tool compares every synthetic history.
- `--windows` defaults to 272000,128000,64000. Each window runs with image input off and on.
- `--disorder N` moves N events of each history, each up to eight positions later, with a fixed seed before both sides read it. Stored histories are in sequence order, so use it to check code that skips work by assuming that order. Both sides must still agree, because the base projection keeps array order and filters by sequence.
- Points sit before each `HistoryCompacted`, after events that change preserved state, at `--points` (60) `ResponseEnded` boundaries and at the end. `--state-points` (40) and `--compaction-points` (all) cap the first two kinds. Points that a synthetic history marks always run.

Each point also runs the operational projections that the agent loop and the server read: pending and queued input, submitted input, run bindings and accounts, recovery events and cells, the replay decision, the thread run, the pending question, run tasks, open tasks, pending worker calls, the latest response, delegated workers, task continuation, stopped tasks, closed tasks, stale work, the cell inventory, tool progress, retained sessions, withheld attachments and open command sessions. They run on the stored history, and again on the planned history when the point accepts input. Their fields start with `stored.` or `planned.`. Arguments come from the reference: the active run, the last run, one older run, a sample of queued input IDs and one unknown ID. The directory instruction loader runs on the planned history with fakes. Its `find` derives files from the touched paths and returns earlier delivered files, sometimes with new text. The tool compares the touched paths and the appended `InstructionsLoaded` data.

If a checkout has `packages/agent-loop/src/history-lineage.ts`, the tool replays the history cache for that side. Each point extends the previous array with the new events and calls `followHistory(previous, next)`. Every `--reload-every` points (7, or 0 to disable), it copies every event and calls `followHistory(undefined, copy)`, as a revision change does. Both sides read the same arrays, and the summary shows `lineage` for each side.

- `--input-ids N` (24) caps the queued IDs that `isQueuedInput` checks.
- A function that a checkout does not export is skipped. The tool names it on stderr and in `summary.skipped`.

`coverage.operations` counts the points that reached each operational path, the instruction loads that appended files, and the lineage loads, extensions and reloads. The base side runs `projectStaleWork` in quadratic time, so the snapshots take about 200 seconds and `--select 8` about 120 seconds.

Each history prints one JSON line, and the run ends with a summary line. `firstDifferences` identifies the evaluation point, the applicable window and the output field. Use `--show N` to limit these entries. For private debugging, `--values show` includes object paths and excerpts from both values. The process exits with 1 when any output differs. `coverage` counts the preserved paths that the run reached, using helpers from the reference checkout. Check it before you trust a clean result. Under `plannedCut`, `heldAcrossCut`, `queuedAcrossCompaction` and `responseAcrossCut` stay at zero by design, because a planned cut always falls on an entry boundary. `timings` gives the median and total per function for each side, and the sides alternate at each point. A reference compared with itself shows ratios between 0.99 and 1.01, and functions that take microseconds can show 1.4 from noise alone. Share only reviewed aggregate counts and timings in the pull request. Raw reports can contain local paths, thread IDs and account details. Keep output from `--values show` private, including when the command fails.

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
