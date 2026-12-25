import type { CellId, InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { SqlClient, Statement } from 'effect/sql'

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

const inIndex = (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  index: string,
  filter: Statement.Fragment,
) => sql`sequence IN (
  SELECT sequence FROM thread_events INDEXED BY ${sql(index)} WHERE thread_id = ${id} AND ${filter}
)`

const receiptIndex = 'thread_events_input_receipt'

const sourceIndexes = { user: receiptIndex, assistant: 'thread_events_assistant_text' }

export const sourceEvents = (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  source: LogQuery['source'],
  range: Statement.Fragment,
) => {
  const filter = sql`${range} AND ${sourceFilter(sql, source)}`

  return source === 'user' || source === 'assistant'
    ? inIndex(sql, id, sourceIndexes[source], filter)
    : filter
}

export const queuedInputs = (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  inputs: ReadonlyArray<InputId>,
  through: number,
) =>
  inIndex(
    sql,
    id,
    receiptIndex,
    sql`${receiptEvent(sql)} AND sequence <= ${through}
      AND json_extract(payload, '$.inputId') IN (SELECT value FROM json_each(${JSON.stringify(inputs)}))
      AND json_extract(payload, '$._tag') = 'InputQueued'`,
  )

export const runStart = (sql: SqlClient.SqlClient, id: ThreadId, runs: ReadonlySet<RunId>) => {
  const run = sql`CASE WHEN json_valid(payload) THEN json_extract(payload, '$.runId') END`
  const tag = sql`CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') END`

  const firstEvent = sql`
    SELECT CASE WHEN COUNT(DISTINCT ${run}) = ${runs.size} THEN MIN(sequence) END
    FROM thread_events WHERE thread_id = ${id} AND ${lifecycleEvent(sql)}
      AND ${run} IN (SELECT value FROM json_each(${JSON.stringify([...runs])}))
  `

  return sql`COALESCE((
    SELECT sequence FROM thread_events WHERE thread_id = ${id} AND ${lifecycleEvent(sql)}
      AND sequence < (${firstEvent}) AND ${tag} IN ('RunEnded', 'RunCancelled')
    ORDER BY sequence DESC LIMIT 1
  ), 1)`
}

export const cellStart = (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  runs: ReadonlySet<RunId>,
  cells: ReadonlySet<CellId>,
) => sql`(
  SELECT CASE WHEN COUNT(DISTINCT json_extract(payload, '$.cellId')) = ${cells.size}
    THEN MIN(sequence) ELSE 1 END
  FROM thread_events INDEXED BY thread_events_cell_lifecycle
  WHERE thread_id = ${id} AND ${sql.literal(cellLifecycle)}
    AND json_extract(payload, '$.runId') IN (SELECT value FROM json_each(${JSON.stringify([...runs])}))
    AND COALESCE(json_extract(payload, '$.cellId'), '') IN (SELECT value FROM json_each(${JSON.stringify([...cells])}))
    AND json_extract(payload, '$._tag') = 'CellStarted'
)`
