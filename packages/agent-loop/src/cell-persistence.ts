import { CellId, RunId, ThreadId } from '@harness/contracts/ids'
import { historyWriteSpan } from '@harness/contracts/server-trace'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Option, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { CellValues, mergeCellValues } from './cell-values.ts'
import type { CellWrites } from './cell-values.ts'
import { eventWriter } from './event-writer.ts'
import type { ThreadStoreError } from './thread-store.ts'

type Start = Extract<ThreadEventData, { _tag: 'CellStarted' }>

type Completion = Extract<ThreadEventData, { _tag: 'CellEnded' }> & { readonly status: 'Completed' }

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
    completion: Completion,
    writes: CellWrites,
    stopped: () => boolean,
  ) => Effect.Effect<Extract<ThreadEvent, { _tag: 'CellEnded' }>, ThreadStoreError>
}

const cellLifecycle = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
    IN ('CellStarted', 'CellEnded', 'RunCancelled', 'RunEnded') END
`

export const cellStorageReady = (sql: SqlClient.SqlClient) =>
  sql`
    SELECT 1 FROM sqlite_schema WHERE (type = 'table' AND name = 'thread_cell_values')
      OR (type = 'index' AND name = 'thread_events_cell_lifecycle')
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
    CREATE INDEX IF NOT EXISTS thread_events_cell_lifecycle
    ON thread_events (thread_id, json_extract(payload, '$.runId'), COALESCE(json_extract(payload, '$.cellId'), ''))
    WHERE ${cellLifecycle(sql)}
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
  notify: ((threadId: ThreadId) => void) | undefined,
): CellPersistence => {
  const write = eventWriter(sql)
  const encodedLimit = 4 * 1024 * 1024

  const select = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: Schema.Struct({ entries: Schema.fromJsonString(CellValues) }),
    execute: (threadId) => sql`
      SELECT CASE WHEN length(CAST(entries AS BLOB)) <= ${encodedLimit} THEN entries END AS entries
      FROM thread_cell_values WHERE thread_id = ${threadId}
    `,
  })

  const lifecycle = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: ThreadId, runId: RunId, cellId: CellId }),
    Result: Schema.Struct({ tag: Schema.String }),
    execute: ({ threadId, runId, cellId }) => sql`
      SELECT json_extract(payload, '$._tag') AS tag FROM thread_events INDEXED BY thread_events_cell_lifecycle
      WHERE thread_id = ${threadId} AND ${cellLifecycle(sql)}
        AND json_extract(payload, '$.runId') = ${runId}
        AND COALESCE(json_extract(payload, '$.cellId'), '') IN ('', ${cellId})
    `,
  })

  const read = (threadId: ThreadId) =>
    select(threadId).pipe(
      Effect.map((row) => (Option.isSome(row) ? row.value.entries : [])),
      Effect.catchTag('SchemaError', () => Effect.fail('Invalid cell storage.')),
    )

  const transaction = <A, E>(threadId: ThreadId, operation: Effect.Effect<A, E>) =>
    sql.withTransaction(operation).pipe(
      Effect.tap(() => Effect.sync(() => notify?.(threadId))),
      Effect.mapError(appendError),
      Effect.withSpan(historyWriteSpan, { attributes: { threadId, eventCount: 1 } }),
    )

  return {
    startCell: (threadId, start) =>
      transaction(
        threadId,
        Effect.gen(function* () {
          const snapshot = yield* read(threadId)
          const event = yield* write(threadId, start)

          return { event, snapshot }
        }),
      ),
    commitCell: (threadId, completion, writes, stopped) =>
      transaction(
        threadId,
        Effect.gen(function* () {
          const { runId, cellId } = completion
          const events = yield* lifecycle({ threadId, runId, cellId })

          if (
            !events.some(({ tag }) => tag === 'CellStarted') ||
            events.some(({ tag }) => tag === 'CellEnded')
          ) {
            return yield* Effect.fail('Cell is no longer active.')
          }

          const merged = writes.length === 0 ? [] : mergeCellValues(yield* read(threadId), writes)

          if (events.some(({ tag }) => tag === 'RunCancelled' || tag === 'RunEnded') || stopped()) {
            const { checkpoint: _discard, ...cancelled } = completion

            return yield* write(threadId, { ...cancelled, status: 'Interrupted' })
          }

          if (writes.length === 0) {
            return yield* write(threadId, completion)
          }

          if (!merged) {
            return yield* write(threadId, { ...completion, status: 'Failed' })
          }

          yield* sql`
            INSERT INTO thread_cell_values (thread_id, entries) VALUES (${threadId}, ${JSON.stringify(merged)})
            ON CONFLICT(thread_id) DO UPDATE SET entries = excluded.entries
          `

          return yield* write(threadId, completion)
        }),
      ),
  }
}
