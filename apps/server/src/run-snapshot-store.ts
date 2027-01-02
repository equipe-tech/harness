import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { RunChange } from '@harness/contracts/run-changes'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

const SavedRange = Schema.Struct({
  path: Schema.String,
  root: Schema.String,
  git: Schema.String,
  from: Schema.String,
  to: Schema.String,
  files: Schema.Natural,
  additions: Schema.Natural,
  deletions: Schema.Natural,
  only: Schema.NullOr(Schema.Array(Schema.String)),
})

export type SavedRange = typeof SavedRange.Type

const Ranges = Schema.fromJsonString(Schema.Array(SavedRange))

const encodeRanges = Schema.encodeEffect(Ranges)

const RunStart = Schema.Literals(['Pending', 'Fresh', 'Previous', 'Unknown', 'TooLarge'])

export type RunStart = typeof RunStart.Type

const RunRow = Schema.Struct({
  thread: ThreadId,
  runId: RunId,
  ordinal: Schema.Natural,
  start: RunStart,
  state: Schema.Literals(['Open', 'Saved', 'Unsupported', 'Failed', 'TooLarge']),
  ranges: Ranges,
})

export type RunRow = typeof RunRow.Type

const terminalTags = ['RunEnded', 'RunCancelled', 'RunPaused']

const ThreadRun = Schema.Struct({ thread: ThreadId, runId: RunId })

export const makeRunSnapshotStore = Effect.fnUntraced(function* (database: string) {
  const sql = Context.get(yield* Layer.build(threadDatabaseWriter(database)), SqlClient.SqlClient)

  yield* sql`
    CREATE TABLE IF NOT EXISTS run_changes (
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      start TEXT NOT NULL,
      state TEXT NOT NULL,
      sequence INTEGER,
      ranges TEXT NOT NULL,
      updates INTEGER NOT NULL,
      PRIMARY KEY (thread_id, run_id)
    ) STRICT, WITHOUT ROWID
  `

  yield* sql`
    CREATE TABLE IF NOT EXISTS run_snapshot_repositories (
      thread_id TEXT NOT NULL,
      repository TEXT NOT NULL,
      PRIMARY KEY (thread_id, repository)
    ) STRICT, WITHOUT ROWID
  `

  const columns = sql`
    r.thread_id AS thread, r.run_id AS runId, r.ordinal, r.start, r.state, r.ranges
  `

  const row = SqlSchema.findOneOption({
    Request: ThreadRun,
    Result: RunRow,
    execute: ({ thread, runId }) =>
      sql`SELECT ${columns} FROM run_changes r WHERE r.thread_id = ${thread} AND r.run_id = ${runId}`,
  })

  const find = (thread: ThreadId, runId: RunId) =>
    Effect.map(row({ thread, runId }), Option.getOrUndefined)

  const ended = sql`
    EXISTS (
      SELECT 1 FROM thread_events e WHERE e.thread_id = r.thread_id AND e.sequence = r.sequence
        AND json_extract(e.payload, '$.runId') = r.run_id
    )
  `

  const shown = SqlSchema.findAll({
    Request: ThreadId,
    Result: Schema.Struct({
      runId: RunId,
      sequence: RunChange.fields.sequence,
      state: RunRow.fields.state,
      ranges: Ranges,
    }),
    execute: (thread) => sql`
      SELECT r.run_id AS runId, r.sequence, r.state, r.ranges FROM run_changes r
      WHERE r.thread_id = ${thread} AND (r.ranges <> '[]' OR r.state = 'TooLarge') AND ${ended}
      ORDER BY r.sequence
    `,
  })

  const unfinished = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ thread: ThreadId, runId: RunId, sequence: Schema.Natural }),
    execute: () => sql`
      SELECT thread, runId, sequence FROM (
        SELECT r.thread_id AS thread, r.run_id AS runId, (
          SELECT MAX(e.sequence) FROM thread_events e WHERE e.thread_id = r.thread_id
            AND json_extract(e.payload, '$._tag') IN ${sql.in(terminalTags)}
            AND json_extract(e.payload, '$.runId') = r.run_id
        ) AS sequence
        FROM run_changes r WHERE r.state = 'Open'
      ) WHERE sequence IS NOT NULL
    `,
  })

  const deleted = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ thread: ThreadId, repository: Schema.String }),
    execute: () => sql`
      SELECT thread_id AS thread, repository FROM run_snapshot_repositories
      WHERE thread_id NOT IN (SELECT id FROM threads)
    `,
  })

  return {
    find,
    open: (thread: ThreadId, runId: RunId) =>
      Effect.gen(function* () {
        const inserted = yield* sql`
          INSERT INTO run_changes (thread_id, run_id, ordinal, start, state, ranges, updates)
          SELECT id, ${runId},
            (SELECT COALESCE(MAX(ordinal), 0) + 1 FROM run_changes WHERE thread_id = ${thread}),
            'Pending', 'Open', '[]', 0
          FROM threads WHERE id = ${thread}
          ON CONFLICT (thread_id, run_id) DO NOTHING
          RETURNING run_id
        `

        return { created: inserted.length > 0, run: yield* find(thread, runId) }
      }),
    started: ({ thread, runId }: RunRow, start: RunStart) =>
      sql`
        UPDATE run_changes SET start = ${start} WHERE thread_id = ${thread} AND run_id = ${runId}
      `.pipe(Effect.asVoid),
    reopened: ({ thread, runId }: RunRow) =>
      sql`
        UPDATE run_changes SET state = 'Open' WHERE thread_id = ${thread} AND run_id = ${runId}
      `.pipe(Effect.asVoid),
    previousEnd: (thread: ThreadId, ordinal: number) =>
      sql<{ readonly ordinal: number }>`
        SELECT ordinal FROM run_changes
        WHERE thread_id = ${thread} AND ordinal < ${ordinal} AND state = 'Saved'
        ORDER BY ordinal DESC LIMIT 1
      `.pipe(Effect.map((rows) => rows[0]?.ordinal)),
    save: (
      { thread, runId }: RunRow,
      result: Pick<RunRow, 'start' | 'state' | 'ranges'>,
      sequence: number,
    ) =>
      Effect.flatMap(
        encodeRanges(result.ranges),
        (ranges) => sql`
          UPDATE run_changes SET start = ${result.start}, state = ${result.state}, ranges = ${ranges},
            sequence = ${sequence}, updates = updates + 1
          WHERE thread_id = ${thread} AND run_id = ${runId}
        `,
      ).pipe(Effect.asVoid),
    remember: (thread: ThreadId, repository: string) =>
      sql`
        INSERT INTO run_snapshot_repositories (thread_id, repository)
        VALUES (${thread}, ${repository}) ON CONFLICT DO NOTHING
      `.pipe(Effect.asVoid),
    forget: (thread: ThreadId, repository: string) =>
      sql`
        DELETE FROM run_snapshot_repositories
        WHERE thread_id = ${thread} AND repository = ${repository}
      `.pipe(Effect.asVoid),
    shown,
    unfinished: Effect.flatMap(
      sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'thread_events'`,
      (history) => (history.length === 0 ? Effect.succeed([]) : unfinished(undefined)),
    ),
    deleted: deleted(undefined),
  }
})
