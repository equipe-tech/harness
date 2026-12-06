import { SqliteClient } from '@effect/sql-sqlite-bun'
import { ThreadId } from '@harness/contracts/ids'
import { RecordedAt, ThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Clock, Context, Data, Effect, Layer, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import type { Statement } from 'effect/sql'

export class ThreadStoreError extends Data.TaggedError('ThreadStoreError')<{
  readonly operation: 'open' | 'append' | 'read'
  readonly cause: unknown
}> {}

const EventPayload = Schema.fromJsonString(ThreadEventData)

const EventRow = Schema.Struct({
  sequence: ThreadSequence,
  recordedAt: RecordedAt,
  payload: EventPayload,
})

export class ThreadStore extends Context.Service<
  ThreadStore,
  {
    readonly append: (
      threadId: ThreadId,
      event: ThreadEventData,
    ) => Effect.Effect<ThreadEvent, ThreadStoreError>
    readonly appendBatch: (
      threadId: ThreadId,
      events: ReadonlyArray<ThreadEventData>,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>
    readonly read: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>
  }
>()('@harness/agent-loop/ThreadStore') {
  static readonly sqlite = (filename: string) => sqliteStore(filename)
}

const hasRecordedAt = (columns: ReadonlyArray<{ readonly name: string }>) =>
  columns.some(({ name }) => name === 'recorded_at')

const accountBinding = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ProviderAccountBound'
    AND json_type(payload, '$.account') = 'text' AND json_extract(payload, '$.account') <> '' END
`

const taskWait = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload)
    THEN json_extract(payload, '$._tag') IN ('TaskDelegated', 'TaskFinished') END
`

const storeIndexes = ['thread_events_account_binding', 'thread_events_task_waits']

export const latestThreadAccount = (
  sql: SqlClient.SqlClient,
  threadId: Statement.Fragment,
): Statement.Fragment => sql`(
  SELECT json_extract(payload, '$.account') FROM thread_events INDEXED BY thread_events_account_binding
  WHERE thread_id = ${threadId} AND ${accountBinding(sql)} ORDER BY sequence DESC LIMIT 1
)`

export const readThreadsWithPendingTasks = (filename: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    const index = yield* sql`
      SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'thread_events_task_waits'
    `

    if (index.length === 0) {
      return []
    }

    const rows = yield* sql<{ readonly threadId: string }>`
      SELECT thread_id AS threadId FROM thread_events INDEXED BY thread_events_task_waits
      WHERE ${taskWait(sql)}
      GROUP BY thread_id
      HAVING SUM(CASE json_extract(payload, '$._tag') WHEN 'TaskDelegated' THEN 1 ELSE -1 END) > 0
    `

    return rows.map(({ threadId }) => ThreadId.make(threadId))
  }).pipe(
    Effect.provide(SqliteClient.layer({ filename, readonly: true })),
    Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause })),
  )

const sqliteStore = (filename: string) =>
  Layer.effect(
    ThreadStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient

      const columns = sql<{
        readonly name: string
      }>`SELECT name FROM pragma_table_info('thread_events')`

      const indexes = sql`
        SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name IN ${sql.in(storeIndexes)}
      `

      if (!hasRecordedAt(yield* columns) || (yield* indexes).length < storeIndexes.length) {
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const current = yield* columns

            if (current.length === 0) {
              yield* sql`
                CREATE TABLE thread_events (
                  thread_id TEXT NOT NULL,
                  sequence INTEGER NOT NULL CHECK (sequence > 0),
                  payload TEXT NOT NULL,
                  recorded_at INTEGER,
                  PRIMARY KEY (thread_id, sequence)
                ) WITHOUT ROWID
              `
            } else if (!hasRecordedAt(current)) {
              yield* sql`ALTER TABLE thread_events ADD COLUMN recorded_at INTEGER`
            }

            yield* sql`
              CREATE INDEX IF NOT EXISTS thread_events_account_binding
              ON thread_events (thread_id, sequence) WHERE ${accountBinding(sql)}
            `

            yield* sql`
              CREATE INDEX IF NOT EXISTS thread_events_task_waits
              ON thread_events (thread_id, sequence) WHERE ${taskWait(sql)}
            `
          }),
        )
      }

      const insert = SqlSchema.findOne({
        Request: Schema.Struct({
          threadId: ThreadId,
          payload: EventPayload,
          recordedAt: Schema.Natural,
        }),
        Result: Schema.Struct({ sequence: ThreadSequence }),
        execute: ({ threadId, payload, recordedAt }) => sql`
          INSERT INTO thread_events (thread_id, sequence, payload, recorded_at)
          SELECT ${threadId}, COALESCE(MAX(sequence), 0) + 1, ${payload}, ${recordedAt}
          FROM thread_events WHERE thread_id = ${threadId}
          RETURNING sequence
        `,
      })

      const select = SqlSchema.findAll({
        Request: ThreadId,
        Result: EventRow,
        execute: (threadId) => sql`
          SELECT sequence, payload, recorded_at AS recordedAt
          FROM thread_events WHERE thread_id = ${threadId} ORDER BY sequence
        `,
      })

      const write = Effect.fnUntraced(function* (threadId: ThreadId, event: ThreadEventData) {
        const recordedAt = yield* Clock.currentTimeMillis
        const { sequence } = yield* insert({ threadId, payload: event, recordedAt })

        return { ...event, sequence, recordedAt }
      })

      const commit = <A, E>(effect: Effect.Effect<A, E>) =>
        sql
          .withTransaction(effect)
          .pipe(Effect.mapError((cause) => new ThreadStoreError({ operation: 'append', cause })))

      return ThreadStore.of({
        append: (threadId, event) => commit(write(threadId, event)),
        appendBatch: (threadId, events) =>
          commit(Effect.forEach(events, (event) => write(threadId, event))),
        read: (threadId) =>
          select(threadId).pipe(
            Effect.map((rows) =>
              rows.map(({ sequence, payload, recordedAt }) => ({
                ...payload,
                sequence,
                recordedAt,
              })),
            ),
            Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause })),
          ),
      })
    }),
  ).pipe(
    Layer.provide(SqliteClient.layer({ filename })),
    Layer.catch((error) =>
      Layer.effect(
        ThreadStore,
        Effect.fail(new ThreadStoreError({ operation: 'open', cause: error })),
      ),
    ),
  )
