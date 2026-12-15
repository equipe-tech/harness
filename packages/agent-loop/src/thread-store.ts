import { SqliteClient } from '@effect/sql-sqlite-bun'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { historyWriteSpan } from '@harness/contracts/server-trace'
import { RecordedAt, StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { RunFailure, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Array as Arr, Clock, Context, Data, Effect, Layer, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import type { Statement } from 'effect/sql'

import { threadDatabaseWriter } from './thread-database.ts'
import { runLifecycleTags } from './thread-status.ts'

export class ThreadStoreError extends Data.TaggedError('ThreadStoreError')<{
  readonly operation: 'open' | 'append' | 'read'
  readonly cause: unknown
}> {}

const EventPayload = Schema.fromJsonString(StoredThreadEventData)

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

  static readonly savedAssistantReference = (
    filename: string,
    threadId: ThreadId,
    variants: Arr.NonEmptyReadonlyArray<string>,
    matches: (text: string) => boolean,
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient

      const candidates = Arr.dedupe(variants).map(
        (value) => sql`instr(json_extract(payload, '$.item.text'), ${value}) > 0`,
      )

      const select = SqlSchema.findAll({
        Request: ThreadId,
        Result: Schema.Struct({
          text: Schema.String,
          startedAt: RecordedAt,
          recordedAt: RecordedAt,
        }),
        execute: (id) => sql`
          SELECT json_extract(payload, '$.item.text') AS text, recorded_at AS recordedAt,
            (SELECT recorded_at FROM thread_events WHERE thread_id = ${id} AND sequence = 1) AS startedAt
          FROM thread_events INDEXED BY thread_events_assistant_text
          WHERE thread_id = ${id} AND ${assistantText(sql)} AND ${sql.or(candidates)}
          ORDER BY sequence DESC
        `,
      })

      return Arr.findFirst(yield* select(threadId), ({ text }) => matches(text))
    }).pipe(
      Effect.provide(eventDatabase(filename)),
      Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause })),
    )
}

const hasRecordedAt = (columns: ReadonlyArray<{ readonly name: string }>) =>
  columns.some(({ name }) => name === 'recorded_at')

const accountBinding = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ProviderAccountBound'
    AND json_type(payload, '$.account') = 'text' AND json_extract(payload, '$.account') <> '' END
`

const receiptEvent = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
    IN ('InputQueued', 'QuestionAnswered') END
`

const assistantText = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ItemCompleted'
    AND json_extract(payload, '$.item._tag') = 'AssistantText'
    AND json_type(payload, '$.item.text') = 'text'
    AND json_type(payload, '$.runId') = 'text' AND json_extract(payload, '$.runId') <> ''
    AND json_type(payload, '$.responseId') = 'text' AND json_extract(payload, '$.responseId') <> '' END
`

const workerProgress = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
    IN ('TaskDelegated', 'WorkerMessaged', 'TaskAsked', 'TaskFinished', 'QuestionAsked',
      'RunEnded', 'RunCancelled', 'RunPaused') END
`

const workerProgressIndex = 'thread_events_worker_progress'

const priorTaskIndexes = ['thread_events_task_waits', 'thread_events_task_progress']

const taskIndexes = [workerProgressIndex, ...priorTaskIndexes]

const storeIndexes = [
  'thread_events_account_binding',
  'thread_events_input_receipt',
  'thread_events_assistant_text',
  workerProgressIndex,
  'thread_events_lifecycle',
]

const lifecycleTags = runLifecycleTags.map((tag) => `'${tag}'`).join(', ')

export const lifecycleEvent = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') IN (${sql.literal(lifecycleTags)}) ELSE 1 END
`

export const latestThreadAccount = (
  sql: SqlClient.SqlClient,
  threadId: Statement.Fragment,
): Statement.Fragment => sql`(
  SELECT json_extract(payload, '$.account') FROM thread_events INDEXED BY thread_events_account_binding
  WHERE thread_id = ${threadId} AND ${accountBinding(sql)} ORDER BY sequence DESC LIMIT 1
)`

const TaskProgress = Schema.Struct({ threadId: ThreadId, sequence: ThreadSequence })

const decodeTaskProgress = Schema.decodeUnknownEffect(Schema.Array(TaskProgress))

const readTaskEvents = (
  filename: string,
  query: (sql: SqlClient.SqlClient) => Effect.Effect<ReadonlyArray<unknown>, unknown>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    const indexes = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN ${sql.in(taskIndexes)}
    `

    if (indexes.length === 0) {
      return []
    }

    if (indexes.every(({ name }) => name !== workerProgressIndex)) {
      yield* Effect.asVoid(ThreadStore).pipe(Effect.provide(sqliteStore(filename)))
    }

    return yield* decodeTaskProgress(yield* query(sql))
  }).pipe(
    Effect.provide(SqliteClient.layer({ filename, readonly: true })),
    Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause })),
  )

export const readOpenTaskRuns = (filename: string) =>
  readTaskEvents(
    filename,
    (sql) => sql`
      SELECT open.threadId, (
        SELECT MAX(sequence) FROM thread_events latest WHERE latest.thread_id = open.threadId
      ) AS sequence
      FROM (
        SELECT thread_id AS threadId,
          MAX(CASE WHEN json_extract(payload, '$._tag')
            IN ('TaskDelegated', 'WorkerMessaged', 'TaskAsked', 'TaskFinished') THEN sequence END) AS task,
          MAX(CASE WHEN json_extract(payload, '$._tag')
            IN ('RunEnded', 'RunCancelled') THEN sequence END) AS stopped
        FROM thread_events INDEXED BY thread_events_worker_progress
        WHERE ${workerProgress(sql)}
        GROUP BY thread_id
      ) open
      WHERE open.task > COALESCE(open.stopped, 0)
    `,
  )

export const readTaskProgress = (filename: string, threads: ReadonlyArray<ThreadId>) =>
  threads.length === 0
    ? Effect.succeed([])
    : readTaskEvents(
        filename,
        (sql) => sql`
          SELECT thread_id AS threadId, MAX(sequence) AS sequence
          FROM thread_events INDEXED BY thread_events_worker_progress
          WHERE thread_id IN ${sql.in(threads)} AND ${workerProgress(sql)}
          GROUP BY thread_id
        `,
      )

const eventDatabase = (filename: string) =>
  Layer.effect(
    SqlClient.SqlClient,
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
              CREATE INDEX IF NOT EXISTS thread_events_input_receipt
              ON thread_events (thread_id, json_extract(payload, '$.inputId'), sequence)
              WHERE ${receiptEvent(sql)}
            `

            yield* sql`
              CREATE INDEX IF NOT EXISTS thread_events_assistant_text
              ON thread_events (thread_id, sequence) WHERE ${assistantText(sql)}
            `

            yield* sql`
              CREATE INDEX IF NOT EXISTS thread_events_lifecycle
              ON thread_events (thread_id, sequence) WHERE ${lifecycleEvent(sql)}
            `

            yield* sql`DROP INDEX IF EXISTS thread_events_task_waits`

            yield* sql`
              CREATE INDEX IF NOT EXISTS thread_events_worker_progress
              ON thread_events (thread_id, sequence) WHERE ${workerProgress(sql)}
            `
          }),
        )
      }

      return sql
    }),
  ).pipe(Layer.provide(threadDatabaseWriter(filename)))

const toEvent = ({ sequence, payload, recordedAt }: typeof EventRow.Type): ThreadEvent => ({
  ...payload,
  sequence,
  recordedAt,
})

export const readInputReceiptEvents = (filename: string, threadId: ThreadId, inputId: InputId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    const select = SqlSchema.findAll({
      Request: Schema.fromJsonString(InputId),
      Result: EventRow,
      execute: (key) => sql`
        WITH receipt AS (
          SELECT sequence, json_extract(payload, '$._tag') AS tag
          FROM thread_events INDEXED BY thread_events_input_receipt
          WHERE thread_id = ${threadId} AND ${receiptEvent(sql)}
            AND json_extract(payload, '$.inputId') = json_extract(${key}, '$')
          ORDER BY sequence LIMIT 1
        )
        SELECT sequence, payload, recorded_at AS recordedAt FROM thread_events
        WHERE thread_id = ${threadId} AND sequence IN (
          SELECT sequence FROM receipt
          UNION ALL
          SELECT sequence + 1 FROM receipt WHERE tag = 'QuestionAnswered'
            AND sequence + 1 = (SELECT MAX(sequence) FROM thread_events WHERE thread_id = ${threadId})
          UNION ALL
          SELECT (
            SELECT sequence FROM thread_events
            WHERE thread_id = ${threadId} AND sequence > receipt.sequence
              AND json_extract(payload, '$._tag') IN ('InputAccepted', 'InputWithdrawn')
              AND json_extract(payload, '$.inputId') = json_extract(${key}, '$')
            ORDER BY sequence LIMIT 1
          ) FROM receipt WHERE tag = 'InputQueued'
        ) ORDER BY sequence
      `,
    })

    return (yield* select(inputId)).map(toEvent)
  }).pipe(
    Effect.provide(eventDatabase(filename)),
    Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause })),
  )

const eventWriter = (sql: SqlClient.SqlClient) => {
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

  return Effect.fnUntraced(function* (threadId: ThreadId, event: ThreadEventData) {
    const recordedAt = yield* Clock.currentTimeMillis
    const { sequence } = yield* insert({ threadId, payload: event, recordedAt })

    return { ...event, sequence, recordedAt }
  })
}

export const archiveHistory = (sql: SqlClient.SqlClient) => {
  const write = eventWriter(sql)

  const pending = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: Schema.Struct({ threadId: ThreadId, inputId: InputId }),
    execute: (ids) => sql`
      SELECT thread_id AS threadId, json_extract(payload, '$.inputId') AS inputId
      FROM thread_events queued INDEXED BY thread_events_input_receipt
      WHERE thread_id IN ${sql.in(ids)} AND ${receiptEvent(sql)}
        AND json_extract(payload, '$._tag') = 'InputQueued'
        AND json_extract(payload, '$.delivery') = 'FollowUp'
        AND json_type(payload, '$.background') IN ('true', 'array')
        AND NOT EXISTS (
          SELECT 1 FROM thread_events settled
          WHERE settled.thread_id = queued.thread_id AND settled.sequence > queued.sequence
            AND json_extract(settled.payload, '$._tag') IN ('InputAccepted', 'InputWithdrawn')
            AND json_extract(settled.payload, '$.inputId') = json_extract(queued.payload, '$.inputId')
        )
      ORDER BY sequence
    `,
  })

  const withdrawBackgroundInputs = Effect.fnUntraced(function* (ids: ReadonlyArray<ThreadId>) {
    const receipts = yield* sql`
      SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'thread_events_input_receipt'
    `

    if (receipts.length === 0 || ids.length === 0) {
      return
    }

    for (const { threadId, inputId } of yield* pending(ids)) {
      yield* write(threadId, { _tag: 'InputWithdrawn', inputId })
    }
  })

  return {
    withdrawBackgroundInputs,
    endPausedWorker: (worker: ThreadId, runId: RunId, failure: RunFailure) =>
      write(worker, { _tag: 'RunEnded', runId, failure }),
  }
}

const sqliteStore = (filename: string) =>
  Layer.effect(
    ThreadStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const write = eventWriter(sql)

      const select = SqlSchema.findAll({
        Request: ThreadId,
        Result: EventRow,
        execute: (threadId) => sql`
          SELECT sequence, payload, recorded_at AS recordedAt
          FROM thread_events WHERE thread_id = ${threadId} ORDER BY sequence
        `,
      })

      const commit = <A, E>(threadId: ThreadId, eventCount: number, effect: Effect.Effect<A, E>) =>
        sql.withTransaction(effect).pipe(
          Effect.mapError((cause) => new ThreadStoreError({ operation: 'append', cause })),
          Effect.withSpan(historyWriteSpan, { attributes: { threadId, eventCount } }),
        )

      return ThreadStore.of({
        append: (threadId, event) => commit(threadId, 1, write(threadId, event)),
        appendBatch: (threadId, events) =>
          commit(
            threadId,
            events.length,
            Effect.forEach(events, (event) => write(threadId, event)),
          ),
        read: (threadId) =>
          select(threadId).pipe(
            Effect.map((rows) => rows.map(toEvent)),
            Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause })),
          ),
      })
    }),
  ).pipe(
    Layer.provide(eventDatabase(filename)),
    Layer.catch((error) =>
      Layer.effect(
        ThreadStore,
        Effect.fail(new ThreadStoreError({ operation: 'open', cause: error })),
      ),
    ),
  )
