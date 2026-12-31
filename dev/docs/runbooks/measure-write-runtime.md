# Measure write runtime

Use this procedure to locate time spent in the [agent loop](read-the-server-trace.md#measure-the-agent-loop-as-a-thread-grows), grouped appends, reader traffic and model request construction. The [stager](../../../apps/server/scripts/write-runtime.ts) instruments only a fresh copy. [ADR-0082](../adr/0082-group-waiting-event-appends.md) describes when distinct threads can share a commit.

## Before you start

- Use a local checkout, Git and the workspace Bun toolchain. Use only the synthetic workload and its own checkpointed snapshots. No live server, account, credentials, production database or provider calls are required.
- Record `git rev-parse HEAD`, `git status --short`, `bun --version`, host and build mode. Check that no unrelated tracked edits affect the fixture. The stager copies on-disk tracked files under `apps` and `packages`, workspace manifests and the probe sources. It does not copy Git metadata or installed dependencies.
- Allow disk space for a second install, snapshots, optional executable and raw files. Use a private disposable directory outside the checkout. Traces include SQL text, IDs, timings and command arguments. Do not publish raw files.
- Run serially on an otherwise idle machine. Use separate processes and output directories. Keep an uninstrumented control with identical build, workload, snapshot and worker flags. The probe retains records in memory and adds work to the measured path. Do not use its memory, CPU or timings as the baseline.

## Steps

1. From the checkout root, stage a new directory. Its parent must exist. The stager compares the copied inputs against the checkout before and after copying, then verifies the pinned hashes and unique anchors. It installs with the frozen lockfile and writes `write-runtime.json` last. Keep that manifest with the run. Review `changed` for tracked edits. Use the manifest's commit, `sourceDigest` of the input paths and bytes before instrumentation, and individual source/probe hashes, not the staged benchmark's Git fields.

   ```sh
   bun install --frozen-lockfile --ignore-scripts
   work=$(mktemp -d)
   bun apps/server/scripts/write-runtime.ts "$work/tree"
   cd "$work/tree"
   ```

2. Set `PHASE3A_RAW` to a new absolute path under a private directory you own, such as `$work` above. The benchmark requires a Unix user ID, creates the trace directory with mode 0700 and writes new files with mode 0600. It refuses existing destinations, even empty directories or symbolic links. Start with a smoke run. Explicitly set `--turns`; without it single-thread mode may run thousands of turns.

   ```sh
   PHASE3A_RAW="$work/source" bun apps/server/scripts/benchmark-agent-loop.ts \
     --tool code-mode --threads 1 --turns 1 --snapshot-dir "$work/source-snapshots" \
     > "$work/source.jsonl"
   ```

3. For the embedded workers, compile in the same staged root. The database worker, cell worker and QuickJS asset must all travel with the executable. Omit `--cell-worker` when running it.

   ```sh
   bun compile apps/server/scripts/benchmark-agent-loop.ts \
     packages/agent-loop/src/database-worker.ts packages/agent-loop/src/cell-worker.ts \
     --root=. --asset=packages/agent-loop/node_modules/quickjs-wasi/quickjs.wasm \
     --outfile=apps/server/dist/benchmark-agent-loop
   PHASE3A_RAW="$work/embedded" apps/server/dist/benchmark-agent-loop \
     --tool code-mode --threads 1 --turns 1 --snapshot-dir "$work/embedded-snapshots" \
     > "$work/embedded.jsonl"
   ```

4. For concurrent comparisons, use `--threads 1`, `8`, `32` or `64` with the same number of warm turns. Increase load only after checking memory and file descriptor limits. Each actor first runs one extra cold turn. For the single watched thread replace `--threads N` with `--tabs 4` and count the first turn in `--turns`. Never combine these options. To resume, add `--resume /absolute/path/to/synthetic.sqlite` using a matching workload and either one saved thread or the same number of threads. See [concurrent workload rules](read-the-server-trace.md#measure-concurrent-threads-on-one-server-database).
5. To test the effect of the writer group limit, repeat an otherwise identical staged run with `PHASE3A_WRITER_CAP=1` or a larger limit such as `64`. The default is 16. This changes only the append queue in the copy, not reader batching. A full group alone does not show that the cap split a waiting append. Count actual full splits, separate duplicate keys and compare commits, queue wait, execution and round trips across repeated runs. Keep raw traces and benchmark JSON lines for each run separately.
6. From the original checkout or the staged copy, summarize the last N completed warm turns **per thread** for the one-call Code Mode fixture. The report needs no recorder settings. For the embedded smoke run above:

   ```sh
   bun apps/server/scripts/write-turns.ts "$work/embedded" 1
   ```

   Match N to the concurrent warm turn count or the single-thread checkpoint window. The [report](../../../apps/server/scripts/write-runtime/turn-coverage.ts) gives per-turn means and nearest-rank p50, p95 and p99 in milliseconds. `queued`, `accepted` and `first_request` start at submit. `append` is the union of the selected turn's committed enqueue-to-join intervals, clipped to submit through return. Cancelled, superseded, rejected and failed attempts without a commit do not contribute. A selected turn must have at least one commit and every commit must have a join. `outside_append` is the complement of `append`, not CPU time.

   `second_gap` starts at the outer tool finish and ends at the next provider request. Within it, `gap_plan` is the inclusive request construction span and `gap_context` includes `gap_projection` plus compaction projections. `gap_other` excludes the union of context, messages and committed appends. It can include reader waits, scheduling and other work. Do not sum percentiles.

### Compare workloads

Use a clean archive of the same commit for the untouched control. Install and build both copies before timing. Run a separate smoke process, then six blocks per scenario. Alternate control/probe and probe/control. With a third arm use all six permutations. Before **each process**, record idle CPU and load and exclude overlapping builds or tests. Keep the acceptance threshold fixed, preserve interrupted blocks separately and repeat the whole block. Report the median, range, paired deltas and direction counts. A probe can shift scheduling, grouping and memory retention.

Use `--tool code-mode` and a fresh `--snapshot-dir` on both sides. Compare cold separately. For a single thread use `--turns 300 --window 280 --checkpoints 300`, with and without `--tabs 4`. For concurrency use `--threads 8 --turns 50`, then 32 and 64 threads with `--turns 20`. Repeat 64 from source without changing worker flags. Check the single-thread reader counters against the entire process, not just the checkpoint window. Only the concurrent benchmark measures batch throughput.

The tabs are live server watchers, not browser tabs or paint timings. Check watcher settlement against the latest durable sequence, journal continuity and the final workspace projection in the snapshot. Separately run `bun apps/server/scripts/benchmark-workspace-sync.ts --incremental` from the uninstrumented tree. Check decoded updates, recovery after changes and unchanged reconnects, including snapshot fallbacks. This uses catalog renames, not appends. For index and trigger experiments use [SQL replay](measure-write-sql.md) instead of altering a running server.

## Verify

For both runs, require exit status zero and the expected benchmark phases. Compare request digests, event counts, seed and window before comparing timings. Keep evidence outside the repository.

- For the instrumented run, require `main.json`, one `worker-N.json` for each worker from 1 through `main.workers` and no `.recording` marker. Each database worker acknowledges close before saving its file. The pool waits separately for trace completion before retiring the worker. A close reply alone is not proof of a saved trace.
- For the uninstrumented control, use the benchmark output and SQLite snapshot, not worker traces. Check consecutive sequences per thread, matching input and call IDs, outcomes, workspace tails and the retained change journal. Do not equate event counts with append requests or physical commits.

On any drift, discard the partial tree. Run `bun test ./apps/server/scripts/write-runtime/reviewed-sources.test.ts` to check the source pins and parse each transformation without copying the workspace. Still run the stager to check the snapshot, install the dependencies and verify the manifest.

- [Transformed modules](../../../apps/server/scripts/write-runtime/instrument.ts) require the exact reviewed bytes and one occurrence of each anchor at its edit step. Review control flow and timing boundaries, not just matching text.
- [Unmodified dependencies](../../../apps/server/scripts/write-runtime/reviewed-sources.ts) pin the TypeScript syntax, including imports, SQL, types and executable logic. The hash ignores positions, formatting trivia, and two display-only protocol row aliases. It retains both names and sources of thread store re-exports. The manifest still records the full source bytes by digest. Review the semantic diff and the pinned parser version before accepting a new review hash.
- Recheck clock order, joins, receipts and a matching untouched control. Never bypass these checks or combine measurements from different revisions.

### Clock and identity

- Version 3 records the thread roster from the benchmark actors, independently of completed turns. The report requires a full warm window on every listed thread. Regenerate older traces before using this report. Times are in milliseconds. Spans are `[start, end]` on the host's monotonic `performance.now()` timeline. Worker timestamps already include `offset = worker.origin - main.origin` from the two `performance.timeOrigin` values. Do not add it again. Receipt and durable `recordedAt` values are wall-clock metadata, not timing boundaries.
- Join `main.messages` to worker `requests` by `(worker, id)`. Check equal tags and `posted <= received <= started <= finished <= ack`. Treat inversions as a failed clock or join check, not negative latency. `sent` is when the host returned from posting; it can overlap worker receipt. Exclude `Close` because it includes trace flushing. Initialization, monitor control messages and unsolicited notifications are outside this request stream.
- Join `turns`, `providers`, `plans` and `cells` by `(thread, turn)`. Turns are one-based including resumed history. Match plans and providers by `request`, `runId` and `responseId`. `periods` gives `phase, first, count, start, stop` for cold and warm. Without `--threads`, cold is the first measured turn and warm spans the remaining turns, if any, from submit to return. This is not a rolling checkpoint window. Select the matching turns for shorter windows.
- For each `Append`, follow `message.batch` into `batches` (zero-based). Pair non-cancelled members in order with worker `members`; require matching thread keys. Each committed member's `receipts` contains `[sequence, recordedAt]` pairs aligned with `types`. Match by thread and sequence against `durable` rows `[thread, sequence, type, recordedAt]` and observer `events` with one extra observation timestamp. Nested calls use the suffix `:nested`. Durable rows exclude the initial `seed` events per thread.

### Read the intervals

- Use `turns[].marks` for `submit`, `InputQueued`, `InputAccepted`, `request_1`, `tool_finished`, `request_2` and `returned`. Event marks are observer delivery, not SQLite commit or UI paint. `providers[].start..end` measures the scripted provider's request serialization and result checks, not network time.
- In a plan, `currentSpan` and optional `refreshSpan` time actual request ModelContext projections. `measurementSpans` and `cutSpans` time only the inner context projections during compaction. The surrounding input projection, including mention notes, belongs to the inclusive `planStart..planEnd` interval. For the outgoing request, `messagesSpan` includes input projection and message materialization. The enclosing `start..end` includes other work and suspension. Intersect the same thread's request 2 spans with `tool_finished..request_2`, not the entire turn.
- Cell `start..end` covers worker checkout; `begin..done` covers posting Start through host acceptance of Done, including nested tools. `detached` marks cleanup. These are host-observed intervals, not VM CPU time.
- For each queue member, `waiting` is collecting group size, `occupancy` is all members waiting for dispatch on that queue, and `pendingKey` counts earlier unsettled submissions for that thread, all sampled before admission. `close` records the first reason the group stopped collecting: `dispatch`, `full`, `duplicate`, `barrier`, `cancelled` or `failed`. Exclude `fullAndDuplicate` from cap-only splits. Append keys are thread IDs; reader object keys get local numeric IDs.
- `cancelledAt` means the member left before dispatch. An interrupted caller after dispatch has `interruptedAt` and waits for the shared reply before `joined`; keep any committed receipts. `failedAt` marks group failure for each remaining member. Do not infer a dispatch from a failed checkout.
- Split a member's `enqueued..joined` into wait until batch `dispatched`, dispatch to `posted`, outbound IPC through `received`, worker queue through `started`, execution through `finished`, reply delivery through `ack` and caller resumption through `joined`. IPC includes serialization, scheduling and listener work. Reply and resumption gaps can include unrelated host fibers. They do not isolate transport or scheduler overhead. Do not add `posted..sent` again.
- Separate reader and writer by `message.reader`. `lease` indexes `leases` with `start, acquired, released`; reader `admission` indexes `admissions` with priority, depth, available slots, start and admission or rejection. These waits overlap checkout, not extra time. `sql` contains pairs of text index into `texts` and first recognized fixture thread parameter or null. Worker `sqlSpans` times Query, Values and individual grouped Lookups, including binding and materialization. A thread match can include watcher traffic, so overlap does not imply that the turn waited for a read. Count Lookups once per message for round trips and once per member for statements. Other special requests have inclusive execution time, not a census of SQLite statements.
- For SQL writer checkouts, `leases[message.lease].writerOperation` records `SQL` (default), `Checkpoint`, `QuotaRead`, `QuotaUpdate`, `Observation` or `Room`. `Observation` persists pull request state, not observer events. `Room` covers agent and user posts and delivery updates. Both preserve resident history. Turning a room on or off uses `SQL`. Reader and append checkouts have no writer operation.
- Each request reads whether the thread gets standing orders through the reader, inside `start..end` and before `currentSpan`. In the second gap this contributes to `gap_other`. Only the first request of a run that gets them writes a row, as an `SQL` writer checkout.
- Each non-overflow request checks `room_unread` joined to `room_posts` after notices, even when there are no posts. A successful run also checks `background_waits` at run end, unless an empty result is cached. Count these queries as reader traffic, not history tail checks.
- For unread posts, the loop tries to append one `RoomPostsRead` event with host member `guard: room`, not a `Room` SQL checkout. The worker checks access, membership and the unread count through the selected sequence. The insert span includes the trigger that clears those unread rows. During request construction the read and append fall inside `start..end`, before `currentSpan` and compaction. In the second gap, the read contributes to `gap_other` and the committed append to `gap_append`; both are inside `gap_plan`.
- A room delivery also uses `guard: room`, but its event is `InputQueued`. Before the first insert the writer checks the pending delivery, membership and project, not the collaboration switch. A replay uses the saved receipt. Other user inputs still append without a guard.
- A successful run ending with waits uses `guard: waits`. The other guards are `events` and `coordination`. The worker member's `guardSpan` includes the guard query. An unmet guard yields `Superseded`: no sequence lookup, insert or receipt. Treat a fresh read and append as a separate attempt (at most one retry for room posts). Count only the committed attempt toward turn coverage. Do not confuse a new attempt with a busy retry of `BEGIN IMMEDIATE`.
- Worker appends expose `prepareSpan`, `begin..begun`, retry count `retried` when present, `commit..committed` and optional transaction `rollbackSpan`. Inside each member's `start..stop`, use `maxSequenceSpan` and `maxBefore` for the real SELECT, `insertSpans` for inserts including triggers, optional `cellSpan`, and `savepointSpan`, `releaseSpan`, `rollbackSpan` for executed savepoint operations. Missing operations are not samples of zero duration.
- Count a transaction and IPC exchange only once by worker and ID. For per-thread coverage clip the relevant intervals to the chosen window, merge overlaps and subtract their union for time outside writes. Distinguish a caller's wait for a shared commit from worker busy time. Do not add inclusive parent and child times, or overlapping thread times as wall time.

### Check recovery

Neither a clean snapshot nor a trace tests crash recovery. Return to the original, uninstrumented checkout root and run:

```sh
bun test --isolate=modules \
  ./packages/agent-loop/src/writer-crash.test.ts \
  ./apps/server/src/thread-execution-external-effect-recovery.test.ts \
  ./apps/server/src/thread-execution-live-interrupt.test.ts \
  ./packages/agent-loop/src/agent-loop-external-effect-cancellation.test.ts
```

The first two files kill only their own disposable child processes. The last two check live interruption and cancellation without a restart.

A missing reply does not establish rollback. [Recovery](../adr/0012-run-the-agent-loop-item-by-item.md) distinguishes a closed call without a start (`NotRunAfterRestart`) from a start without a result (`InterruptedByRestart`). In the latter case, check the target system before retrying a non-idempotent action. Process death does not simulate loss of power.

## Back out

Stop the disposable process, retain any needed evidence privately, leave the staged tree and remove only the temporary directory created for this run. No server configuration or product code changes.

## If it fails

| Symptom | Action |
| --- | --- |
| Workspace changed during staging | Discard the partial copy. Check the commit and local edits, then retry with the checkout idle. |
| Unreviewed source or anchor mismatch | Discard the partial copy. Review changed owners and timing boundaries before updating the pins and taps. Never bypass the guard. |
| Missing worker file, marker left behind or nonzero exit | Reject the run. Check disk space, worker entry points, workload flags and stderr. Use a fresh directory. |
| Broken identity, IPC order or digest mismatch | Do not aggregate. Verify the build, fixture, origin normalization and snapshot, then reproduce with one warm turn. |
