import { CellId, RunId, ThreadId } from '@harness/contracts/ids'
import { historyWriteSpan } from '@harness/contracts/server-trace'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Option, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import {
  cellLifecycle,
  cellLifecycleSql,
  cellRunState,
  planCellCommit,
  updateCellValuesSql,
} from './cell-commit.ts'
import type { CellCompletion } from './cell-commit.ts'
import { CellSnapshot, cellSnapshotSql } from './cell-snapshot.ts'
import type { CellValues, CellWrites } from './cell-values.ts'
import { lostWorkerError } from './database-protocol.ts'
import { eventWriter } from './event-writer.ts'
import type { serverDatabase } from './thread-database.ts'
import type { ThreadStoreError } from './thread-store.ts'

type Start = Extract<ThreadEventData, { _tag: 'CellStarted' }>

export interface CellPersistence {
  readonly startCell: (
    threadId: ThreadId,
    start: Start,
  ) => Effect.Effect<
    {
      readonly event: Extract<ThreadEvent, { _tag: 'CellStarted' }>
      readonly snapshot: CellValues
    },
    ThreadStoreError
  >
  readonly commitCell: (
    threadId: ThreadId,
    completion: CellCompletion,
    writes: CellWrites,
    stop: SharedArrayBuffer,
  ) => Effect.Effect<Extract<ThreadEvent, { _tag: 'CellEnded' }>, ThreadStoreError>
}

export const cellStorageReady = (sql: SqlClient.SqlClient) =>
  sql`
    SELECT 1 FROM sqlite_schema WHERE (type = 'table' AND name = 'thread_cell_values')
      OR (type = 'index' AND name = 'thread_events_cell_lifecycle_case')
      OR (type = 'trigger' AND name = 'thread_cell_values_delete')
  `.pipe(Effect.map((rows) => rows.length === 3))

export const installCellStorage = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_cell_values (
      thread_id TEXT PRIMARY KEY,
      entries TEXT NOT NULL
    ) WITHOUT ROWID
  `

  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_events_cell_lifecycle_case
    ON thread_events (thread_id, json_extract(payload, '$.runId'), COALESCE(json_extract(payload, '$.cellId'), ''))
    WHERE ${sql.literal(cellLifecycle)}
  `

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS thread_cell_values_delete AFTER DELETE ON thread_events
    WHEN NOT EXISTS (SELECT 1 FROM thread_events WHERE thread_id = OLD.thread_id)
    BEGIN
      DELETE FROM thread_cell_values WHERE thread_id = OLD.thread_id;
    END
  `
})

export const storedCells = (
  sql: SqlClient.SqlClient,
  appendError: (cause: unknown) => ThreadStoreError,
  database: Effect.Success<ReturnType<typeof serverDatabase>>,
): CellPersistence => {
  const write = eventWriter(sql)

  const select = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: CellSnapshot,
    execute: (threadId) => sql.unsafe(cellSnapshotSql, [threadId]),
  })

  const lifecycle = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: ThreadId, runId: RunId, cellId: CellId }),
    Result: Schema.Struct({ tag: Schema.String }),
    execute: ({ threadId, runId, cellId }) =>
      sql.unsafe(cellLifecycleSql, [threadId, runId, cellId]),
  })

  const read = (threadId: ThreadId) =>
    select(threadId).pipe(
      Effect.map((row) => (Option.isSome(row) ? row.value.entries : [])),
      Effect.catchTag('SchemaError', () => Effect.fail('Invalid cell storage.')),
    )

  const transaction = <A, E>(threadId: ThreadId, operation: Effect.Effect<A, E>) =>
    sql
      .withTransaction(operation)
      .pipe(Effect.tap(() => sql.afterCommit(Effect.sync(() => database?.notifyHistory(threadId)))))

  const record = <A, E>(threadId: ThreadId, operation: Effect.Effect<A, E>) =>
    operation.pipe(
      Effect.mapError(appendError),
      Effect.withSpan(
        historyWriteSpan,
        { attributes: { threadId, eventCount: 1 } },
        { captureStackTrace: false },
      ),
    )

  const startCell = Effect.fnUntraced(function* (threadId: ThreadId, start: Start) {
    if (database && Option.isNone(yield* Effect.serviceOption(sql.transactionService))) {
      const [saved] = yield* database.writer.append({
        threadId,
        events: [start],
        cell: { _tag: 'Snapshot' },
      })

      if (saved?.cell?._tag !== 'Started') {
        return yield* Effect.fail(lostWorkerError())
      }

      const { cell, sequence, recordedAt } = saved

      return { event: { ...start, sequence, recordedAt }, snapshot: cell.snapshot }
    }

    return yield* transaction(
      threadId,
      Effect.gen(function* () {
        const snapshot = yield* read(threadId)
        const event = yield* write(threadId, start)

        return { event, snapshot }
      }),
    )
  })

  const commitCell = Effect.fnUntraced(function* (
    threadId: ThreadId,
    completion: CellCompletion,
    writes: CellWrites,
    stop: SharedArrayBuffer,
  ) {
    if (database && Option.isNone(yield* Effect.serviceOption(sql.transactionService))) {
      const [saved] = yield* database.writer.append({
        threadId,
        events: [completion],
        cell: { _tag: 'Commit', writes, stop },
      })

      if (saved?.cell?._tag !== 'Ended') {
        return yield* Effect.fail(lostWorkerError())
      }

      const { cell, sequence, recordedAt } = saved

      return { ...cell.event, sequence, recordedAt }
    }

    return yield* transaction(
      threadId,
      Effect.gen(function* () {
        const { runId, cellId } = completion
        const state = cellRunState(yield* lifecycle({ threadId, runId, cellId }))

        if (state === 'Inactive') {
          return yield* Effect.fail('Cell is no longer active.')
        }

        const current = writes.length === 0 ? [] : yield* read(threadId)
        const plan = planCellCommit(completion, state, current, writes, stop)

        if (plan.entries !== undefined) {
          const rows = yield* sql.unsafe(updateCellValuesSql, [threadId, plan.entries])

          if (rows.length !== 1) {
            return yield* Effect.fail('Cell values were not stored.')
          }
        }

        return yield* write(threadId, plan.event)
      }),
    )
  })

  return {
    startCell: (threadId, start) => record(threadId, startCell(threadId, start)),
    commitCell: (threadId, completion, writes, stop) =>
      record(threadId, commitCell(threadId, completion, writes, stop)),
  }
}
