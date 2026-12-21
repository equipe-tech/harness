import { InputId, ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { historyWriteSpan } from '@harness/contracts/server-trace'
import { RecordedAt } from '@harness/contracts/thread-event'
import type { RunFailure, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Array as Arr, Context, Effect, Function, Layer, Predicate, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import type { Statement } from 'effect/sql'

import { cellStorageReady, installCellStorage, storedCells } from './cell-persistence.ts'
import type { CellPersistence } from './cell-persistence.ts'
import { eventWriter } from './event-writer.ts'
import { historyRevisionCoverage, installHistoryRevisions } from './history-revisions.ts'
import {
  eventIndexes,
  installOpenTaskRuns,
  lifecycleIndex,
  projectedTasks,
  taskProgress,
  taskProjectionState,
  workerProgress,
  workerProgressIndex,
} from './open-task-runs.ts'
import { installProjectionRevisions, projectionRevisionsReady } from './projection-revisions.ts'
import { readHistoryRows, readSavedHistory } from './saved-thread-history.ts'
import type { SavedRow } from './saved-thread-history.ts'
import { makeLogReader, readEventSources } from './saved-thread-log.ts'
import {
  batchThreadLookup,
  ReaderPriority,
  serverDatabase,
  threadDatabaseReader,
  threadDatabaseWriter,
} from './thread-database.ts'
import { assistantText, lifecycleEvent, receiptEvent } from './thread-event-filters.ts'
import { makeThreadLog } from './thread-log.ts'
import { isReaderAdmissionFailure, ThreadStoreError } from './thread-store-error.ts'
import {
  installWorkspaceState,
  workspaceStateStatus,
  workspaceStateTriggers,
} from './thread-workspace-state.ts'
import { installWorkspaceJournal, workspaceJournalCoverage } from './workspace-change-journal.ts'

export { isReaderAdmissionFailure, ThreadStoreError, workspaceStateTriggers }

export { lifecycleEvent, readSavedHistory }

export { readSavedLog, referencesInRun } from './saved-thread-log.ts'

export type { LogBounds } from './thread-log.ts'

const readError = (cause: unknown) => new ThreadStoreError({ operation: 'read', cause })

const appendError = (cause: unknown) => new ThreadStoreError({ operation: 'append', cause })

export class ThreadStore extends Context.Service<
  ThreadStore,
  CellPersistence & {
    readonly readLog: ReturnType<typeof makeLogReader>
    readonly queryLog: Effect.Success<typeof makeThreadLog>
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
    readonly readForSequence: (
      threadId: ThreadId,
      sequence: number,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>
    readonly readForFollow: (
      threadId: ThreadId,
      after: number,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>
    readonly readForRun: (
      threadId: ThreadId,
      inputId?: InputId,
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
      const { sql } = yield* openEventDatabase(filename)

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
    }).pipe(Effect.scoped, Effect.mapError(readError))
}

const hasColumn = (columns: ReadonlyArray<{ readonly name: string }>, column: string) =>
  columns.some(({ name }) => name === column)

const accountBinding = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ProviderAccountBound'
    AND json_type(payload, '$.account') = 'text' AND json_extract(payload, '$.account') <> '' END
`

const storeIndexes = [
  'thread_events_account_binding',
  'thread_events_input_receipt',
  'thread_events_assistant_text',
  workerProgressIndex,
  lifecycleIndex,
]

export const latestThreadAccount = (
  sql: SqlClient.SqlClient,
  threadId: Statement.Fragment,
): Statement.Fragment => sql`(
  SELECT json_extract(payload, '$.account') FROM thread_events INDEXED BY thread_events_account_binding
  WHERE thread_id = ${threadId} AND ${accountBinding(sql)} ORDER BY sequence DESC LIMIT 1
)`

const migrateTaskProjection = (filename: string) =>
  openEventDatabase(filename).pipe(
    Effect.as(true),
    Effect.scoped,
    Effect.catchIf(
      ({ reason }) =>
        Predicate.hasProperty(reason.cause, 'code') && reason.cause.code === 'SQLITE_READONLY',
      () => Effect.succeed(false),
    ),
  )

const readTaskEvents = (filename: string, threads: ReadonlyArray<ThreadId> | null) =>
  Effect.flatMap(serverDatabase(filename), (database) => {
    if (database !== undefined) {
      return Effect.flatMap(database.taskProgress(threads), (saved) =>
        saved !== null
          ? Effect.succeed(saved)
          : Effect.flatMap(migrateTaskProjection(filename), (projected) =>
              taskProgress(database.reader, threads, projected),
            ),
      )
    }

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const saved = yield* projectedTasks(sql, threads)

      if (saved !== null) {
        return saved
      }

      return yield* taskProgress(sql, threads, yield* migrateTaskProjection(filename))
    }).pipe(Effect.provide(threadDatabaseReader(filename)))
  }).pipe(
    Effect.provideService(ReaderPriority, threads === null ? 'Maintenance' : 'Tasks'),
    Effect.mapError(readError),
  )

export const onTaskCommit = (filename: string, notify: () => void) =>
  Effect.flatMap(serverDatabase(filename), (database) =>
    database ? Effect.asVoid(database.subscribeTasks(notify)) : Effect.void,
  )

export const readOpenTaskRuns = (filename: string) => readTaskEvents(filename, null)

export const readTaskProgress = (filename: string, threads: ReadonlyArray<ThreadId>) =>
  threads.length === 0 ? Effect.succeed([]) : readTaskEvents(filename, threads)

const eventColumns = (db: SqlClient.SqlClient) =>
  db<{ name: string }>`SELECT name FROM pragma_table_info('thread_events')`

const needsEventMigration = Effect.fnUntraced(function* (reader: SqlClient.SqlClient) {
  const columns = yield* eventColumns(reader)

  if (!hasColumn(columns, 'recorded_at') || !hasColumn(columns, 'output_zstd')) {
    return true
  }

  const indexes = yield* eventIndexes(reader, storeIndexes)

  if (indexes.filter((index) => !index.outdated).length < storeIndexes.length) {
    return true
  }

  return (
    (yield* taskProjectionState(reader)) !== 'Ready' ||
    (yield* workspaceStateStatus(reader)) !== 'Ready' ||
    !(yield* cellStorageReady(reader))
  )
})

const migrateEvents = (sql: SqlClient.SqlClient, server: boolean) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const current = yield* eventColumns(sql)

      if (current.length === 0) {
        yield* sql`
        CREATE TABLE thread_events (
          thread_id TEXT NOT NULL,
          sequence INTEGER NOT NULL CHECK (sequence > 0),
          payload TEXT NOT NULL,
          recorded_at INTEGER,
          output_zstd BLOB,
          PRIMARY KEY (thread_id, sequence)
        ) WITHOUT ROWID
      `
      } else {
        if (!hasColumn(current, 'recorded_at')) {
          yield* sql`ALTER TABLE thread_events ADD COLUMN recorded_at INTEGER`
        }

        if (!hasColumn(current, 'output_zstd')) {
          yield* sql`ALTER TABLE thread_events ADD COLUMN output_zstd BLOB`
        }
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

      for (const index of yield* eventIndexes(sql, storeIndexes)) {
        if (index.outdated) {
          yield* sql`DROP INDEX ${sql(index.name)}`
        }
      }

      yield* sql`DROP INDEX IF EXISTS thread_events_activity_time`

      yield* sql`
      CREATE INDEX IF NOT EXISTS thread_events_lifecycle
      ON thread_events (thread_id, sequence, recorded_at, payload) WHERE ${lifecycleEvent(sql)}
    `

      yield* sql`DROP INDEX IF EXISTS thread_events_task_waits`

      yield* sql`
      CREATE INDEX IF NOT EXISTS thread_events_worker_progress
      ON thread_events (thread_id, sequence, json_extract(payload, '$._tag'), payload)
      WHERE ${workerProgress(sql)}
    `

      yield* installOpenTaskRuns(sql)

      yield* installWorkspaceState(sql)

      yield* installCellStorage(sql)

      if (server) {
        yield* installProjectionRevisions(sql)

        yield* installHistoryRevisions(sql)

        return yield* installWorkspaceJournal(sql)
      }

      return null
    }),
  )

const inspectEvents = (reader: SqlClient.SqlClient, writer: SqlClient.SqlClient) =>
  reader
    .withTransaction(
      Effect.gen(function* () {
        if (
          (yield* needsEventMigration(reader)) ||
          !(yield* projectionRevisionsReady(reader)) ||
          !(yield* historyRevisionCoverage(reader)).ready
        ) {
          return undefined
        }

        return yield* workspaceJournalCoverage(reader)
      }),
    )
    .pipe(
      Effect.flatMap((checked) =>
        checked === undefined ? migrateEvents(writer, true) : Effect.succeed(checked),
      ),
    )

const openEventDatabase = Effect.fnUntraced(function* (filename: string) {
  const database = yield* serverDatabase(filename)

  if (database) {
    yield* database.ensureEventSchema(inspectEvents(database.reader, database.writer.sql))

    return { sql: database.reader, database }
  }

  const context = yield* Layer.build(threadDatabaseWriter(filename))
  const sql = Context.get(context, SqlClient.SqlClient)

  if (yield* needsEventMigration(sql)) {
    yield* migrateEvents(sql, false)
  }

  return { sql, database }
})

export const readInputReceiptEvents = (filename: string, threadId: ThreadId, inputId: InputId) =>
  Effect.gen(function* () {
    const { sql } = yield* openEventDatabase(filename)

    const key = yield* Schema.encodeEffect(Schema.fromJsonString(InputId))(inputId)

    const rows = yield* sql<SavedRow>`
      WITH receipt AS (
        SELECT sequence, json_extract(payload, '$._tag') AS tag
        FROM thread_events INDEXED BY thread_events_input_receipt
        WHERE thread_id = ${threadId} AND ${receiptEvent(sql)}
          AND json_extract(payload, '$.inputId') = json_extract(${key}, '$')
        ORDER BY sequence LIMIT 1
      )
      SELECT sequence, payload, output_zstd, recorded_at AS recordedAt FROM thread_events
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
    `.pipe(batchThreadLookup)

    return (yield* readHistoryRows(rows, 0)).events
  }).pipe(Effect.scoped, Effect.mapError(readError))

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

type EventDatabase = NonNullable<Effect.Success<ReturnType<typeof serverDatabase>>>

const makeStore = (
  sql: SqlClient.SqlClient,
  database: EventDatabase | undefined,
  queryLog: ThreadStore['Service']['queryLog'],
) => {
  const write = eventWriter(sql)
  const saved = readSavedHistory(sql)

  const read = (threadId: ThreadId) =>
    (database ? database.history.read(threadId) : saved(threadId)).pipe(Effect.mapError(readError))

  const commit = (threadId: ThreadId, events: ReadonlyArray<ThreadEventData>) => {
    if (events.length === 0) {
      return Effect.succeed([])
    }

    const append = database
      ? database.writer.append({ threadId, events }).pipe(
          Effect.map((saved) =>
            events.map((event, index) => {
              const receipt = saved[index]

              if (receipt === undefined) {
                throw new Error('Missing committed event')
              }

              return { ...event, ...receipt }
            }),
          ),
        )
      : sql.withTransaction(Effect.forEach(events, (event) => write(threadId, event)))

    return append.pipe(
      Effect.mapError(appendError),
      Effect.withSpan(historyWriteSpan, {
        attributes: { threadId, eventCount: events.length },
      }),
    )
  }

  return ThreadStore.of({
    readLog: makeLogReader(sql),
    queryLog,
    ...storedCells(database?.writer.sql ?? sql, appendError, database),
    append: (threadId, event) =>
      commit(threadId, [event]).pipe(Effect.map((saved) => Arr.getUnsafe(saved, 0))),
    appendBatch: commit,
    read,
    readForSequence: (threadId, sequence) =>
      (database
        ? database.history.readForSequence(threadId, sequence)
        : readEventSources(sql, threadId, sequence)
      ).pipe(
        Effect.mapError(readError),
        Effect.flatMap((events) => (events ? Effect.succeed(events) : read(threadId))),
      ),
    readForFollow: (threadId, after) =>
      (database ? database.history.readForFollow(threadId, after) : saved(threadId)).pipe(
        Effect.mapError(readError),
      ),
    readForRun: (threadId, inputId) =>
      (database ? database.history.readForRun(threadId, inputId) : saved(threadId)).pipe(
        Effect.mapError(readError),
      ),
  })
}

const storeForDatabase = Function.memoize((database: EventDatabase) =>
  makeStore(database.reader, database, database.queryLog),
)

const sqliteStore = (filename: string) =>
  Layer.effect(
    ThreadStore,
    Effect.gen(function* () {
      const { sql, database } = yield* openEventDatabase(filename)

      return database ? storeForDatabase(database) : makeStore(sql, database, yield* makeThreadLog)
    }).pipe(Effect.mapError((cause) => new ThreadStoreError({ operation: 'open', cause }))),
  )
