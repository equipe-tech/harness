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

2. Record the workload. The capture forwards every argument to the benchmark. Omit `--resume` to start from empty threads.

   ```sh
   TRACE="$WORK/writer-$THREADS.trace"
   WRITE_SQL_CAPTURE="$TRACE" "$WORK/capture" --tool code-mode \
     --threads "$THREADS" --turns 20 --resume "$SEED" > "$WORK/capture-$THREADS.ndjson"
   ```

   The trace is one SQLite file with the database as it was before the first append, the requests in writer order with their original transaction groups, append outcomes and receipts, and a digest of every table at the end. The capture includes Append, Query and Values after setup, except for explicit WAL checkpoints. Other operations are not replayed. For Query and Values it compares failure status, not returned rows. Ignore the timings that the benchmark prints during a capture.

3. List the indexes and triggers that the database really has.

   ```sh
   bun apps/server/scripts/write-sql.ts census "$SEED" > "$WORK/census.json"
   ```

   `counts` separates partial JSON indexes from other indexes, and triggers by the action that fires them. Only insert triggers run on an append. `hinted_by` names the triggers that require an index through `INDEXED BY`. `writes` and `can_fire` come from the trigger text and show possible direct effects, not observed executions. These patterns recognize the fixture schema, including the update branch of its upserts, not arbitrary SQL. Inspect the DDL for indirect effects.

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

   The summary requires all 36 planned runs, one trace and one set of settings.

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

`cold` covers the first turn of every thread and the start of the process. Use `warm` for comparisons.

| Measure | Covers |
| --- | --- |
| `append` | One transaction group, from encoding to receipts |
| `encode` | Event encoding and output compression before `BEGIN` |
| `transaction` | `begin` through `COMMIT` |
| `begin` | `BEGIN IMMEDIATE` and its two busy timeout pragmas |
| `max` | `SELECT MAX(sequence)` for one member |
| `insert` | One event insert with its index updates and triggers |
| `savepoint`, `release` | The savepoint of one member. A group with one member has none |
| `rollback_to` | The undo of one member, only under `rollback` |
| `commit` | `COMMIT`. With `--checkpoint auto` it includes automatic checkpoints |
| `checkpoint` | A passive checkpoint after the commit that passes 1,000 WAL frames, only with `split` |
| `auxiliary` | Cell, guard and retained output statements |
| `statement` | Writer requests that are not appends |
| `*_prepare` | The statement lookup, or its compilation after a cache miss |

- `wal_frames` counts pages written to the WAL. It does not depend on time, so it is the most stable comparison.
- `--checkpoint none` leaves every frame in the WAL. Compare it with `split` to see how a checkpoint affects later commits. The first commit after a checkpoint restarts the WAL and syncs its header.
- `--synchronous default` keeps the level that SQLite gives the writer. `pragmas` reports it. The other levels are diagnostic and change durability.
- `--rollbacks N` repeats the last N shared groups after the replay and injects a failure after the last insert of each member. The writer code then rolls back to its savepoint. Recorded traffic rarely contains a rollback, so this cost has no real frequency.

## Verify

Every replay compares its append replies and the final content of every table with the recording. It fails when an arm saves other events, or when an arm with triggers leaves any table different. `equivalence` lists the tables that arms without triggers leave stale.

State these limits with every result:

- Arms without triggers stop maintaining the workspace state and journal. They do less work than any correct product, so their difference is an upper bound for a trigger change.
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
| `already exists` | A capture never replaces a file | Choose another path for `WRITE_SQL_CAPTURE` |
| `The trace needs a second turn` | The capture has only the first turn of a thread | Capture with `--threads` and at least `--turns 1` |
| `replay is not equivalent` | The checkout, Bun or SQLite differs from the capture, or another connection wrote during it | Capture again from this checkout |
| `Timed N event inserts` | The writer changed its insert statement | Update the statement patterns in [observed-database.ts](../../../apps/server/scripts/write-sql/observed-database.ts) |
| `Expected the 36 planned runs` | A pass stopped or two passes share a file | Start the pass again with a new file |
| `mix traces, settings, engines or pragmas` | Runs from different setups share a file | Keep one file for each trace and set of flags |
