import type { SqlClient, Statement } from 'effect/sql'

import { waitThreadName } from './thread-coordination.ts'
import { lifecycleEvent } from './thread-event-filters.ts'

export const workspaceWaitIndex = 'thread_events_workspace_waits'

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

export const workspaceWaitSequences = (
  sql: SqlClient.SqlClient,
  id: Statement.Fragment,
  after: Statement.Fragment,
  useIndex: boolean,
) => {
  const index = useIndex ? waitIndex(sql) : sql``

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
`
}
