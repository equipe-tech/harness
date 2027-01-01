import type { SqlClient, Statement } from 'effect/sql'

import { waitThreadName } from './thread-coordination.ts'
import { lifecycleEvent } from './thread-event-filters.ts'

export const workspaceWaitIndex = 'thread_events_workspace_waits'
export const boardWaitIndex = 'thread_events_workspace_board_waits'

const boardMarker = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ToolCallStarted'
    AND json_type(payload, '$.nested') IS NULL AND json_type(payload, '$.boardWait') = 'object' END
`

const boardRun = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$.runId') END
`

export const installBoardWaitIndex = (sql: SqlClient.SqlClient) =>
  sql`CREATE INDEX IF NOT EXISTS ${sql(boardWaitIndex)}
    ON thread_events (thread_id, ${boardRun(sql)}, sequence) WHERE ${boardMarker(sql)}`

const indexed = (sql: SqlClient.SqlClient, payload: Statement.Fragment) => sql`
  CASE WHEN json_valid(${payload}) THEN
    CASE json_extract(${payload}, '$._tag')
      WHEN 'ItemCompleted' THEN json_extract(${payload}, '$.item._tag') = 'ToolCall'
        AND json_extract(${payload}, '$.item.name') = ${sql.literal(`'${waitThreadName}'`)}
      WHEN 'ToolCallStarted' THEN json_type(${payload}, '$.nested') IS NULL
      WHEN 'ToolCallFinished' THEN json_type(${payload}, '$.nested') IS NULL
    END
  END
`

const callId = (sql: SqlClient.SqlClient, payload: Statement.Fragment) => sql`
  CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$.toolCallId') END
`

export const installWorkspaceWaitIndex = (sql: SqlClient.SqlClient) =>
  sql`CREATE INDEX IF NOT EXISTS ${sql(workspaceWaitIndex)}
    ON thread_events (thread_id, ${callId(sql, sql`payload`)}, sequence)
    WHERE ${indexed(sql, sql`payload`)}`

const waitCalls = (
  sql: SqlClient.SqlClient,
  id: Statement.Fragment,
  after: Statement.Fragment,
  index: Statement.Fragment,
) => sql`
    SELECT sequence, json_extract(payload, '$.runId') AS run, json_extract(payload, '$.item.toolCallId') AS call
    FROM thread_events ${index}
    WHERE thread_id = ${id} AND ${indexed(sql, sql`payload`)}
      AND ${callId(sql, sql`payload`)} IS NULL AND sequence > ${after}
`

const waitIndex = (sql: SqlClient.SqlClient) => sql`INDEXED BY ${sql(workspaceWaitIndex)}`

export const answeredWaits = (sql: SqlClient.SqlClient, threads: Statement.Fragment) => sql`
  SELECT item.thread_id, json_extract(item.payload, '$.item.arguments.request') AS request, step.sequence
  FROM thread_events item ${waitIndex(sql)} CROSS JOIN thread_events step ${waitIndex(sql)}
  WHERE item.thread_id IN (${threads}) AND ${indexed(sql, sql`item.payload`)}
    AND ${callId(sql, sql`item.payload`)} IS NULL
    AND step.thread_id = item.thread_id AND ${indexed(sql, sql`step.payload`)}
    AND ${callId(sql, sql`step.payload`)} = json_extract(item.payload, '$.item.toolCallId')
    AND json_extract(step.payload, '$.runId') = json_extract(item.payload, '$.runId')
    AND json_extract(step.payload, '$._tag') = 'ToolCallFinished'
    AND json_extract(step.payload, '$.outcome._tag') = 'Completed'
`

export const savedWaitCalls = (sql: SqlClient.SqlClient, threads: Statement.Fragment) => sql`
  SELECT item.thread_id, json_extract(item.payload, '$.item.arguments.request') AS request,
    json_extract(item.payload, '$.runId') = (
      SELECT CASE WHEN json_valid(payload)
        AND json_extract(payload, '$._tag') NOT IN ('RunEnded', 'RunCancelled')
      THEN json_extract(payload, '$.runId') END
      FROM thread_events INDEXED BY thread_events_lifecycle
      WHERE thread_id = item.thread_id AND ${lifecycleEvent(sql)} ORDER BY sequence DESC LIMIT 1
    ) AND NOT EXISTS (
      SELECT 1 FROM thread_events step ${waitIndex(sql)}
      WHERE step.thread_id = item.thread_id AND ${indexed(sql, sql`step.payload`)}
        AND ${callId(sql, sql`step.payload`)} = json_extract(item.payload, '$.item.toolCallId')
        AND json_extract(step.payload, '$.runId') = json_extract(item.payload, '$.runId')
        AND json_extract(step.payload, '$._tag') = 'ToolCallFinished'
    ) AS parked
  FROM thread_events item ${waitIndex(sql)}
  WHERE item.thread_id IN (${threads}) AND ${indexed(sql, sql`item.payload`)}
    AND ${callId(sql, sql`item.payload`)} IS NULL
    AND EXISTS (
      SELECT 1 FROM thread_events step ${waitIndex(sql)}
      WHERE step.thread_id = item.thread_id AND ${indexed(sql, sql`step.payload`)}
        AND ${callId(sql, sql`step.payload`)} = json_extract(item.payload, '$.item.toolCallId')
        AND json_extract(step.payload, '$.runId') = json_extract(item.payload, '$.runId')
        AND json_extract(step.payload, '$._tag') = 'ToolCallStarted'
    )
`

const boardWaitSequences = (
  sql: SqlClient.SqlClient,
  id: Statement.Fragment,
  after: Statement.Fragment,
  index: Statement.Fragment,
  markerIndex: Statement.Fragment,
) => sql`
  WITH boundary AS MATERIALIZED (
    SELECT sequence, CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') END AS tag,
      ${boardRun(sql)} AS run
    FROM thread_events
    WHERE thread_id = ${id} AND sequence > ${after} AND ${lifecycleEvent(sql)}
    ORDER BY sequence DESC LIMIT 1
  ), candidate AS MATERIALIZED (
    SELECT e.sequence, e.payload, b.tag = 'RunPaused' AS resumed
    FROM boundary b CROSS JOIN thread_events e
    WHERE b.tag NOT IN ('RunCancelled', 'RunEnded') AND e.thread_id = ${id}
      AND e.sequence = (
        SELECT sequence FROM thread_events ${markerIndex}
        WHERE thread_id = ${id} AND ${boardMarker(sql)} AND ${boardRun(sql)} = b.run AND sequence > b.sequence
        ORDER BY sequence DESC LIMIT 1
      )
  ), board AS MATERIALIZED (
    SELECT c.sequence AS started, step.sequence AS finished,
      c.resumed AND json_extract(step.payload, '$.outcome._tag') = 'Completed' AS acknowledged
    FROM candidate c LEFT JOIN thread_events step ${index}
      ON step.thread_id = ${id} AND ${indexed(sql, sql`step.payload`)}
        AND ${callId(sql, sql`step.payload`)} = json_extract(c.payload, '$.toolCallId')
        AND step.sequence > c.sequence
        AND json_extract(step.payload, '$.runId') = json_extract(c.payload, '$.runId')
        AND json_extract(step.payload, '$._tag') = 'ToolCallFinished'
    WHERE c.resumed OR (step.sequence IS NULL AND NOT EXISTS (
      SELECT 1 FROM thread_events later WHERE later.thread_id = ${id} AND later.sequence > c.sequence
        AND CASE WHEN json_valid(later.payload) THEN
          json_extract(later.payload, '$.runId') = json_extract(c.payload, '$.runId')
          AND (json_extract(later.payload, '$._tag') = 'ItemCompleted'
            OR (json_extract(later.payload, '$._tag') = 'ToolCallStarted'
              AND json_type(later.payload, '$.nested') IS NULL))
        END
    ))
    ORDER BY step.sequence DESC LIMIT 1
  )
  SELECT value FROM board CROSS JOIN json_each(json_array(board.started, board.finished))
  WHERE value IS NOT NULL AND (board.finished IS NULL OR board.acknowledged)
`

export const workspaceWaitSequences = (
  sql: SqlClient.SqlClient,
  id: Statement.Fragment,
  after: Statement.Fragment,
  useIndex: boolean,
) => {
  const index = useIndex ? waitIndex(sql) : sql``
  const markerIndex = useIndex ? sql`INDEXED BY ${sql(boardWaitIndex)}` : sql``

  return sql`
  WITH waits AS MATERIALIZED (${waitCalls(sql, id, after, index)}), parked AS MATERIALIZED (
    SELECT waits.sequence AS item, MAX(step.sequence) AS started
    FROM waits CROSS JOIN thread_events step ${index}
    WHERE step.thread_id = ${id} AND ${indexed(sql, sql`step.payload`)}
      AND ${callId(sql, sql`step.payload`)} = waits.call
      AND step.sequence > waits.sequence AND json_extract(step.payload, '$.runId') = waits.run
    GROUP BY waits.sequence
    HAVING MAX(json_extract(step.payload, '$._tag') = 'ToolCallFinished') = 0
  )
  SELECT value FROM parked CROSS JOIN json_each(json_array(parked.item, parked.started))
  UNION ALL
  SELECT value FROM (${boardWaitSequences(sql, id, after, index, markerIndex)})
`
}
