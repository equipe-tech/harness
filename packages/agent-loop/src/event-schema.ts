import { Context, Effect, Layer, Predicate } from 'effect'
import { SqlClient } from 'effect/sql'
import type { Statement } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

import { backgroundWaitsReady, installBackgroundWaits } from './background-waits.ts'
import { cellStorageReady, installCellStorage } from './cell-persistence.ts'
import { RequestPolicy } from './database-pool.ts'
import { historyRevisionCoverage, installHistoryRevisions } from './history-revisions.ts'
import type { ReceiptLookup } from './input-receipt.ts'
import {
  eventIndexes,
  installOpenTaskRuns,
  lifecycleIndex,
  replacedIndexes,
  taskProjectionState,
  workerProgress,
  workerProgressIndex,
} from './open-task-runs.ts'
import { installProjectionRevisions, projectionRevisionsReady } from './projection-revisions.ts'
import { installRequestWaits, requestWaitsReady } from './request-waits.ts'
import { installRetainedOutputs, retainedOutputsReady } from './retained-output.ts'
import { installRooms, roomsReady } from './room-schema.ts'
import { ReadSavedHistory, reportUpdate } from './schema-update.ts'
import { installSearchStorage, searchStorageReady } from './search-schema.ts'
import { serverDatabase, threadDatabaseReader, threadDatabaseWriter } from './thread-database.ts'
import {
  acceptedEvent,
  assistantText,
  deliveredReport,
  deliverySettlement,
  lifecycleEvent,
  receiptEvent,
  requestedEvent,
} from './thread-event-filters.ts'
import { installLifecycleEvents } from './thread-lifecycle-events.ts'
import { installWorkspaceState, workspaceStateReady } from './thread-workspace-state.ts'
import { installWorkspaceJournal, workspaceJournalCoverage } from './workspace-change-journal.ts'
import {
  boardWaitIndex,
  installBoardWaitIndex,
  workspaceWaitIndex,
} from './workspace-thread-waits.ts'

const isOutputColumn = ({ name }: { readonly name: string }) => name === 'output_zstd'

const migrationPolicy = { limitMs: 3_600_000, interrupt: 'Retire' } as const

const accountBinding = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ProviderAccountBound'
    AND json_type(payload, '$.account') = 'text' AND json_extract(payload, '$.account') <> '' END
`

const preReportIndexes = [
  'thread_events_account_binding',
  'thread_events_input_receipt',
  'thread_events_accepted_run',
  'thread_events_requests',
  'thread_events_delivery_settled_case',
  'thread_events_assistant_text',
  boardWaitIndex,
  workerProgressIndex,
  lifecycleIndex,
]

const reportIndex = 'thread_events_board_report'

const storeIndexes = [...preReportIndexes, reportIndex]

const savedIndexes = [...storeIndexes, ...replacedIndexes]

const historyIndexes = [...storeIndexes, workspaceWaitIndex, 'thread_events_cell_lifecycle_case']

export const latestThreadAccount = (
  sql: SqlClient.SqlClient,
  threadId: Statement.Fragment,
): Statement.Fragment => sql`(
  SELECT json_extract(payload, '$.account') FROM thread_events INDEXED BY thread_events_account_binding
  WHERE thread_id = ${threadId} AND ${accountBinding(sql)} ORDER BY sequence DESC LIMIT 1
)`

const eventColumns = (db: SqlClient.SqlClient) =>
  db<{ name: string }>`SELECT name FROM pragma_table_info('thread_events')`

const missesIndex = (reader: SqlClient.SqlClient, names: ReadonlyArray<string>) =>
  Effect.map(
    eventIndexes(reader, names),
    (indexes) => indexes.filter((index) => !index.outdated).length < names.length,
  )

const storageChecks = [
  workspaceStateReady,
  backgroundWaitsReady,
  requestWaitsReady,
  roomsReady,
  cellStorageReady,
  retainedOutputsReady,
  searchStorageReady,
]

const needsEventMigration = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  required: ReadonlyArray<string> = storeIndexes,
) {
  const columns = yield* eventColumns(reader)

  if (!columns.some(isOutputColumn)) {
    return true
  }

  const indexes = yield* eventIndexes(reader, [...required, ...replacedIndexes])

  if (indexes.length < required.length || indexes.some((index) => index.outdated)) {
    return true
  }

  for (const ready of storageChecks) {
    if (!(yield* ready(reader))) {
      return true
    }
  }

  return (
    (yield* taskProjectionState(reader)) !== 'Ready' ||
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
      } else if (!current.some(isOutputColumn)) {
        yield* sql`ALTER TABLE thread_events ADD COLUMN output_zstd BLOB`
      }

      yield* sql`
      CREATE INDEX IF NOT EXISTS thread_events_account_binding
      ON thread_events (thread_id, sequence) WHERE ${accountBinding(sql)}
    `

      yield* sql`
      CREATE INDEX IF NOT EXISTS thread_events_requests ON thread_events (thread_id, sequence)
      WHERE ${requestedEvent(sql)}
    `

      yield* sql`
      CREATE INDEX IF NOT EXISTS thread_events_input_receipt
      ON thread_events (thread_id, json_extract(payload, '$.inputId'), sequence)
      WHERE ${receiptEvent(sql)}
    `

      yield* sql`
      CREATE INDEX IF NOT EXISTS thread_events_accepted_run
      ON thread_events (thread_id, json_extract(payload, '$.runId'), sequence, json_extract(payload, '$.inputId'))
      WHERE ${acceptedEvent(sql)}
    `

      yield* sql`
      CREATE INDEX IF NOT EXISTS thread_events_assistant_text
      ON thread_events (thread_id, sequence) WHERE ${assistantText(sql)}
    `

      yield* sql`
      CREATE INDEX IF NOT EXISTS thread_events_board_report
      ON thread_events (thread_id, sequence) WHERE ${deliveredReport(sql)}
    `

      for (const index of yield* eventIndexes(sql, savedIndexes)) {
        if (index.outdated) {
          yield* sql`DROP INDEX ${sql(index.name)}`
        }
      }

      yield* sql`DROP INDEX IF EXISTS thread_events_activity_time`

      yield* sql`
      CREATE INDEX IF NOT EXISTS thread_events_lifecycle
      ON thread_events (thread_id, sequence, recorded_at, payload) WHERE ${lifecycleEvent(sql)}
    `

      yield* sql`
      CREATE INDEX IF NOT EXISTS ${sql(workerProgressIndex)}
      ON thread_events (thread_id, sequence, json_extract(payload, '$._tag'), payload)
      WHERE ${workerProgress(sql)}
    `

      yield* sql`
        CREATE INDEX IF NOT EXISTS thread_events_delivery_settled_case ON thread_events (thread_id, sequence)
        WHERE ${deliverySettlement(sql)}
      `

      yield* installLifecycleEvents(sql)

      yield* installOpenTaskRuns(sql)

      yield* installWorkspaceState(sql)

      yield* installBoardWaitIndex(sql)

      yield* installBackgroundWaits(sql)

      yield* installRequestWaits(sql)

      yield* installRooms(sql)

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
  filename: string,
  reader: SqlClient.SqlClient,
  writer: SqlClient.SqlClient,
) {
  const saved = yield* eventColumns(reader)

  const migration = migrateEvents(writer, true).pipe(
    Effect.provideService(RequestPolicy, migrationPolicy),
  )

  if (saved.length === 0) {
    return yield* migration
  }

  if (!(yield* missesIndex(reader, historyIndexes))) {
    return yield* reportUpdate(migration)
  }

  const read = yield* ReadSavedHistory

  return yield* reportUpdate(Effect.andThen(read(filename), migration))
})

const inspectEvents = (
  filename: string,
  reader: SqlClient.SqlClient,
  writer: SqlClient.SqlClient,
) =>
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
        checked === undefined ? updateEvents(filename, reader, writer) : Effect.succeed(checked),
      ),
    )

export const openEventDatabase = Effect.fnUntraced(function* (
  filename: string,
  lookup?: ReceiptLookup,
) {
  const database = yield* serverDatabase(filename)

  if (database) {
    const check = lookup && (yield* database.history.receiptProbe(lookup))

    if (check?.receipt) {
      return { sql: database.reader, database, receipt: check.receipt }
    }

    const receipt = yield* database.ensureEventSchema(
      inspectEvents(database.filename, database.reader, database.writer.sql),
      check?.probe,
    )

    return { sql: database.reader, database, receipt }
  }

  const context = yield* Layer.build(threadDatabaseWriter(filename))
  const sql = Context.get(context, SqlClient.SqlClient)

  if (yield* needsEventMigration(sql)) {
    yield* migrateEvents(sql, false)
  }

  return { sql, database, receipt: undefined }
})

export const isReadOnlyDatabase = ({ reason }: SqlError) =>
  Predicate.hasProperty(reason.cause, 'code') && reason.cause.code === 'SQLITE_READONLY'

export const openMessageFileDatabase = (filename: string) =>
  openEventDatabase(filename).pipe(
    Effect.map(({ sql }) => ({ sql, useReportIndex: true })),
    Effect.catchIf(isReadOnlyDatabase, (error) =>
      Effect.gen(function* () {
        const context = yield* Layer.build(threadDatabaseReader(filename))
        const sql = Context.get(context, SqlClient.SqlClient)

        if (
          !(yield* missesIndex(sql, [reportIndex])) ||
          (yield* needsEventMigration(sql, preReportIndexes))
        ) {
          return yield* Effect.fail(error)
        }

        return { sql, useReportIndex: false }
      }),
    ),
  )
