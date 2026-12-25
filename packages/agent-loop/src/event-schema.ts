import { Context, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import type { Statement } from 'effect/sql'

import { cellStorageReady, installCellStorage } from './cell-persistence.ts'
import { RequestPolicy } from './database-pool.ts'
import { historyRevisionCoverage, installHistoryRevisions } from './history-revisions.ts'
import {
  eventIndexes,
  installOpenTaskRuns,
  lifecycleIndex,
  taskProjectionState,
  workerProgress,
  workerProgressIndex,
} from './open-task-runs.ts'
import { installProjectionRevisions, projectionRevisionsReady } from './projection-revisions.ts'
import { installRetainedOutputs, retainedOutputsReady } from './retained-output.ts'
import { reportUpdate } from './schema-update.ts'
import { installSearchStorage, searchStorageReady } from './search-schema.ts'
import { serverDatabase, threadDatabaseWriter } from './thread-database.ts'
import {
  assistantText,
  deliverySettlement,
  lifecycleEvent,
  receiptEvent,
} from './thread-event-filters.ts'
import { installLifecycleEvents } from './thread-lifecycle-events.ts'
import { installWorkspaceState, workspaceStateStatus } from './thread-workspace-state.ts'
import { installWorkspaceJournal, workspaceJournalCoverage } from './workspace-change-journal.ts'

const migrationPolicy = { limitMs: 3_600_000, interrupt: 'Retire' } as const

const hasColumn = (columns: ReadonlyArray<{ readonly name: string }>, column: string) =>
  columns.some(({ name }) => name === column)

const accountBinding = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ProviderAccountBound'
    AND json_type(payload, '$.account') = 'text' AND json_extract(payload, '$.account') <> '' END
`

const storeIndexes = [
  'thread_events_account_binding',
  'thread_events_input_receipt',
  'thread_events_requests',
  'thread_events_delivery_settled',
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
    !(yield* cellStorageReady(reader)) ||
    !(yield* retainedOutputsReady(reader)) ||
    !(yield* searchStorageReady(reader)) ||
    !(yield* historyRevisionCoverage(reader)).ready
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
      CREATE INDEX IF NOT EXISTS thread_events_requests ON thread_events (thread_id, sequence)
      WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ThreadRequested' END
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

      yield* sql`
        CREATE INDEX IF NOT EXISTS thread_events_delivery_settled ON thread_events (thread_id, sequence)
        WHERE ${deliverySettlement(sql)}
      `

      yield* installLifecycleEvents(sql)

      yield* installOpenTaskRuns(sql)

      yield* installWorkspaceState(sql)

      yield* installCellStorage(sql)

      yield* installRetainedOutputs(sql)

      yield* installHistoryRevisions(sql)

      yield* installSearchStorage(sql)

      if (server) {
        yield* installProjectionRevisions(sql)

        return yield* installWorkspaceJournal(sql)
      }

      return null
    }),
  )

const updateEvents = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  writer: SqlClient.SqlClient,
) {
  const saved = yield* eventColumns(reader)

  const migration = migrateEvents(writer, true).pipe(
    Effect.provideService(RequestPolicy, migrationPolicy),
  )

  return yield* saved.length === 0 ? migration : reportUpdate(migration)
})

const inspectEvents = (reader: SqlClient.SqlClient, writer: SqlClient.SqlClient) =>
  reader
    .withTransaction(
      Effect.gen(function* () {
        if ((yield* needsEventMigration(reader)) || !(yield* projectionRevisionsReady(reader))) {
          return undefined
        }

        return yield* workspaceJournalCoverage(reader)
      }),
    )
    .pipe(
      Effect.flatMap((checked) =>
        checked === undefined ? updateEvents(reader, writer) : Effect.succeed(checked),
      ),
    )

export const openEventDatabase = Effect.fnUntraced(function* (filename: string) {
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
