# Measure the SQL cost of event appends

Use this to find how much of an event append goes to the partial JSON indexes, the triggers on `thread_events`, the sequence lookup, savepoints, commits and WAL checkpoints.
The [capture entry](../../../apps/server/scripts/write-sql-capture.ts) runs the [agent loop benchmark](read-the-server-trace.md#measure-the-agent-loop-as-a-thread-grows) and records the writer from its first append until shutdown.
The [replay](../../../apps/server/scripts/write-sql.ts) sends those requests to a disposable copy of the starting database, through the same [`appendEvents`](../../../packages/agent-loop/src/database-worker-append.ts) as the writer.

A replay is a synthetic SQL measurement. Repeated blocks on one trace sample machine noise, not different group formation or event mixes. It never shows how long a turn, a run or a server request takes. Confirm any gain with the agent loop benchmark.

## Before you start

- Run from the repository root with installed dependencies. No server, provider or account is involved.
- Never point the capture at a user's database. `--resume` takes a snapshot that the benchmark saved.
- Use an idle machine on a stable power state. Run one replay at a time.
- Keep every file outside the repository. A trace holds the starting database, recorded SQL and events. Only replay files you captured yourself. The digest checks for damage, not trust.

## Steps

1. Build the capture entry with both workers, then save a short starting group. Use the thread count that you want to measure.

   ```sh
   WORK=$(mktemp -d)
   THREADS=32
   bun compile apps/server/scripts/write-sql-capture.ts \
     packages/agent-loop/src/database-worker.ts packages/agent-loop/src/cell-worker.ts \
     --root=. --asset=packages/agent-loop/node_modules/quickjs-wasi/quickjs.wasm \
     --outfile="$WORK/capture"
   WRITE_SQL_CAPTURE="$WORK/seed.trace" "$WORK/capture" --tool code-mode \
     --threads "$THREADS" --turns 1 --snapshot-dir "$WORK"
   SEED="$WORK/agent-loop-code-mode-2-threads-$THREADS.sqlite"
   ```

2. Record the workload. Pass `--turns` explicitly. The capture uses the benchmark options directly. Use a fresh output path on a local filesystem that supports hard links. For capture and replay, use a volume whose resolved ancestors belong to you or root. Group- or world-writable directories must have the sticky bit set. The capture waits for database close before computing the final digests. It publishes the staged trace with mode 0600 after the benchmark succeeds and only if the path is still free. Omit `--resume` to start from empty threads.

   ```sh
   TRACE="$WORK/writer-$THREADS.trace"
   WRITE_SQL_CAPTURE="$TRACE" "$WORK/capture" --tool code-mode \
     --threads "$THREADS" --turns 20 --resume "$SEED" > "$WORK/capture-$THREADS.ndjson"
   ```

   The trace is one SQLite file with the database as it was before the first append, the requests in writer order with their original transaction groups, append outcomes and receipts, and a digest of every table at the end. Version 2 compares each SQLite storage class and value, retaining full integer precision and the bytes of text and blobs. The capture includes Append, Query and Values after setup, including explicit WAL checkpoints for snapshots. Older version 2 captures omitted these requests. Regenerate captures made with snapshot checkpoints before comparing WAL behavior. Other operations are not replayed. For Query and Values it compares failure status, not returned rows. Cell completion uses the decision in the writer receipt, not a later read of the stop flag. An append group error prevents publication. Ignore the timings that the benchmark prints during a capture.

3. List the indexes and triggers that the database really has.

   ```sh
   bun apps/server/scripts/write-sql.ts census "$SEED" > "$WORK/census.json"
   ```

   `counts` separates partial JSON indexes from other indexes, and triggers by the action that fires them. Of the triggers on `thread_events`, only insert triggers fire directly on an append. The timed insert also includes triggers on other tables. For example, updating an existing `thread_workspace_state` row fires the workspace journal's `AFTER UPDATE` trigger.

   Compare the census on fresh snapshots from both revisions before attributing a difference to a schema change. In particular, `thread_events_accepted_run` indexes `InputAccepted` events even when the workload never makes a reference lookup. A capture from before that migration measures a different set of writes.

   `hinted_by` names the triggers that require an index through `INDEXED BY`. `writes` and `can_fire` come from the trigger text and show possible direct effects, not observed executions. These patterns recognize the fixture schema, including the update branch of its upserts, not arbitrary SQL. Inspect the DDL for indirect effects.

4. Run six balanced blocks. Replace `gate` with the check that the machine is ready. It runs before each replay.

   ```sh
   replay_blocks() {
     output=$1
     shift
     bun apps/server/scripts/write-sql.ts plan | while read -r block position arm; do
       gate </dev/null || exit 1
       bun apps/server/scripts/write-sql.ts replay --trace "$TRACE" --arm "$arm" \
         --block "$block" --position "$position" "$@" </dev/null >> "$output" || exit 1
     done
   }

   replay_blocks "$WORK/transactions.ndjson"
   replay_blocks "$WORK/statements.ndjson" --probe statements --checkpoint split
   ```

   The first pass times whole transactions with automatic checkpoints, as the writer runs them. The second pass times each statement and moves the checkpoint out of `COMMIT`. Use the first for totals and the second for shares.

5. Compare the arms.

   ```sh
   bun apps/server/scripts/write-sql.ts summarize "$WORK/transactions.ndjson"
   bun apps/server/scripts/write-sql.ts summarize "$WORK/statements.ndjson"
   ```

   The summary requires all 36 planned runs, one trace and one set of settings. Each phase needs one `append` sample per group and one `statement` sample per other writer request. With `--probe statements`, count `insert` samples against attempted inserts, not submitted events. A split checkpoint may run in only some arms.

   Keep the same checkout, replay directory and device throughout. `volume` records the resolved parent directory and device even when `--directory` is omitted. Do not mix output from different script versions.

6. To isolate syncs or rollbacks, run another pass with its own output file.

   ```sh
   replay_blocks "$WORK/sync-off.ndjson" --probe statements --checkpoint split --synchronous off
   replay_blocks "$WORK/rollbacks.ndjson" --probe statements --checkpoint split --rollbacks 200
   ```

## Read the arms

| Arm | JSON indexes | Triggers | `INDEXED BY` |
| --- | --- | --- | --- |
| `product`, `product-repeat` | Kept | Kept | Kept |
| `unhinted` | Kept | Kept | Removed |
| `no-indexes` | Dropped | Kept | Removed |
| `no-triggers` | Kept | Dropped | Removed |
| `neither` | Dropped | Dropped | Removed |

Some triggers and the cell commit query require a JSON index by name, so SQLite rejects them once the index is gone. The four factorial arms therefore remove the hints. `hint_removal` compares `unhinted` with `product`. When it is not close to `noise`, the query plans changed and the factorial arms do not describe the product schema. `noise` compares two identical arms.

Each contrast is a difference inside one block, reported as the median, minimum and maximum of six blocks and the number of blocks above zero. `indexes_with_triggers` and `indexes_without_triggers` give the index cost with and without triggers. `interaction` is their difference. When it is not close to `noise`, report both costs instead of adding index and trigger costs. Triggers read through the indexes, so dropping the indexes can also make a trigger slower.

## Read the measures

`cold` covers the recorded requests through the first completed turn on every thread. Timers exclude process startup and replay setup. Use `warm` for comparisons.

| Measure | Covers |
| --- | --- |
| `append` | One transaction group, from encoding to receipts |
| `encode` | Event encoding and output compression before `BEGIN` |
| `transaction` | `begin` through `COMMIT` |
| `begin` | `BEGIN IMMEDIATE` and its two busy timeout pragmas |
| `max` | `SELECT MAX(sequence)` for one member |
| `insert` | One attempted event insert, including index updates, triggers and failed attempts |
| `savepoint`, `release` | The savepoint of one member. A group with one member has none |
| `rollback_to` | The undo of one member after rejection or an injected fault |
| `commit` | `COMMIT`. With `--checkpoint auto` it includes automatic checkpoints |
| `checkpoint` | A passive checkpoint after the commit that passes 1,000 WAL frames, only with `split` |
| `auxiliary` | Cell, guard and retained output statements |
| `statement` | Writer requests that are not appends |
| `*_prepare` | The statement lookup, or its compilation after a cache miss |

- `wal_frames` counts committed WAL frames sampled outside transactions. It excludes spills that roll back and does not measure physical writes. With `--checkpoint auto` the count is unavailable (`null`).
- `--checkpoint none` disables periodic checkpoints. Every policy replays explicit snapshot checkpoints in order as writer statements. Their WAL truncations do not subtract previously committed frames. Compare it with `split` to see how a checkpoint affects later commits. The first commit after a checkpoint restarts the WAL and syncs its header.
- `--synchronous default` keeps the level that SQLite gives the writer. `pragmas` reports it. The other levels are diagnostic and change durability.
- With `--probe statements`, `inserts` counts attempts, failures among those attempts and submitted events skipped before insertion. A successful insert may still roll back.
- `--rollbacks N` reuses up to N of the last groups with at least two committed members without cell operations or guards. It repeats those members after the replay and faults each after its own last successful insert. The writer rolls back to its savepoint. The summary separates the injected workload, sample counts and timing contrasts under `rollback`. It is null when disabled and reports zero groups if none qualify. Do not infer a real rollback frequency from injected faults.

## Verify

On the closed disposable copy, setup restores the recorded schema version after applying the arm. This preserves the guard used by recorded history checkpoint writes. Every replay compares its append outcomes and committed receipts and the final content of every table with the recording. It fails when an arm saves other events, or when an arm with triggers leaves any table different. `equivalence` lists the tables that arms without triggers leave stale.

State these limits with every result:

- Arms without triggers stop maintaining the workspace state and journal. They do less work than any correct product, so their difference is an upper bound for a trigger change.
- An arm without triggers may not replay a run that ends while it holds background waits. If the replay depends on a trigger to populate `background_waits`, the append guard can supersede a recorded commit. The replay must stop as not equivalent. Capture a workload without background waits for these arms.
- Arms without JSON indexes make indexed reads scan the thread. The product also reads through those indexes outside the writer. A replay does not measure that cost.
- The replay sends requests without pauses, readers, worker messages or model work. It keeps the recorded groups, but a faster writer would form other groups.
- Dropped indexes leave free pages that later inserts reuse. `layout` reports them.
- Statement timers add time to every statement. To isolate this overhead compare `transaction` with and without `--probe statements` under the same checkpoint policy. Comparing the two example passes also changes checkpoint policy.

## Back out

Each replay deletes its database when it ends. The capture and the census never write to their source. Remove `$WORK` when the results are in the issue or pull request.

## If it fails

| Symptom | Cause | Action |
| --- | --- | --- |
| `The benchmark ended without a writer trace` | The benchmark failed, or the writer did not close | Read the error above the message and capture again |
| `Expected 2` at `["version"]` | The capture predates the typed table digests | Capture again using this checkout |
| `already exists` | A capture never replaces a file | Choose another path for `WRITE_SQL_CAPTURE` |
| `The trace needs a second turn` | The capture has only the first turn of a thread | Capture with `--threads` and at least `--turns 1` |
| `The capture asked for` | The recorded workload ended early | Check thread count and successful turn endings before repeating the capture |
| `The replay did not keep the recorded schema version` | The schema cookie differs after setup | Check the SQLite build and the disposable copy |
| `The rollback probe did not reach its own failure` | A member failed before the injection | Inspect the rejected member and its constraints |
| `replay is not equivalent` | The checkout, Bun or SQLite differs from the capture, or another connection wrote during it | Capture again from this checkout |
| `Timed N event inserts` | The writer changed its insert statement | Update the statement patterns in [observed-database.ts](../../../apps/server/scripts/write-sql/observed-database.ts) |
| `Expected the 36 planned runs` | A pass stopped or two passes share a file | Start the pass again with a new file |
| `mix traces, settings, engines, pragmas or replay volumes` | Runs from different setups share a file | Keep one file for each trace and set of flags |
