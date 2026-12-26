import type { CellId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { cellLifecycle } from './cell-commit.ts'
import { assistantText, lifecycleEvent, receiptEvent } from './thread-event-filters.ts'
import type { LogQuery } from './thread-log.ts'

export const sourceFilter = (sql: SqlClient.SqlClient, source: LogQuery['source']) => {
  const filters = {
    user: sql`(${receiptEvent(sql)} AND json_type(payload, '$.origin') IS NULL)`,
    assistant: assistantText(sql),
    tool: sql`CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ToolCallFinished' END`,
  }

  return source ? filters[source] : sql.or(Object.values(filters))
}

export const sourceEvents = (sql: SqlClient.SqlClient, source: LogQuery['source']) =>
  source === 'assistant'
    ? sql`thread_events INDEXED BY thread_events_assistant_text`
    : sql`thread_events`

export const runStart = (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  runs: ReadonlySet<RunId>,
  through: number,
) => {
  const run = sql`CASE WHEN json_valid(payload) THEN json_extract(payload, '$.runId') END`
  const tag = sql`CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') END`

  const firstEvent = sql`
    SELECT CASE WHEN COUNT(DISTINCT ${run}) = ${runs.size} THEN MIN(sequence) END
    FROM thread_events WHERE thread_id = ${id} AND ${lifecycleEvent(sql)}
      AND sequence < ${through} AND ${run} IN (SELECT value FROM json_each(${JSON.stringify([...runs])}))
  `

  return sql`COALESCE((
    SELECT sequence FROM thread_events WHERE thread_id = ${id} AND ${lifecycleEvent(sql)}
      AND sequence < (${firstEvent}) AND ${tag} IN ('RunEnded', 'RunCancelled')
    ORDER BY sequence DESC LIMIT 1
  ), 1)`
}

const cellEvents = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const indexes = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'thread_events'
      AND name IN ('thread_events_cell_lifecycle_case', 'thread_events_cell_lifecycle')
  `

  if (indexes.some(({ name }) => name === 'thread_events_cell_lifecycle_case')) {
    return sql`thread_events INDEXED BY thread_events_cell_lifecycle_case WHERE ${sql.literal(cellLifecycle)}`
  }

  if (indexes.length > 0) {
    return sql`thread_events INDEXED BY thread_events_cell_lifecycle
      WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
        IN ('CellStarted', 'CellEnded', 'RunCancelled', 'RunEnded') END`
  }

  return sql`thread_events WHERE ${sql.literal(cellLifecycle)}`
})

export const cellStart = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  runs: ReadonlySet<RunId>,
  cells: ReadonlySet<CellId>,
  through: number,
) {
  return sql`(
    SELECT CASE WHEN COUNT(DISTINCT json_extract(payload, '$.cellId')) = ${cells.size}
      THEN MIN(sequence) ELSE 1 END
    FROM ${yield* cellEvents(sql)} AND thread_id = ${id} AND sequence < ${through}
      AND json_extract(payload, '$.runId') IN (SELECT value FROM json_each(${JSON.stringify([...runs])}))
      AND COALESCE(json_extract(payload, '$.cellId'), '') IN (SELECT value FROM json_each(${JSON.stringify([...cells])}))
      AND json_extract(payload, '$._tag') = 'CellStarted'
  )`
})
