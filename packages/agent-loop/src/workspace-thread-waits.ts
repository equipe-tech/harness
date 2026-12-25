import type { SqlClient, Statement } from 'effect/sql'

import { waitThreadName } from './thread-coordination.ts'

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

export const threadWaitSequences = (sql: SqlClient.SqlClient, id: Statement.Fragment) => sql`
  WITH waits AS MATERIALIZED (${waitCalls(sql, id, sql`0`, waitIndex(sql))})
  SELECT sequence FROM waits
  UNION ALL
  SELECT step.sequence FROM waits CROSS JOIN thread_events step ${waitIndex(sql)}
  WHERE step.thread_id = ${id} AND ${indexed(sql, sql`step.payload`)}
    AND ${callId(sql, sql`step.payload`)} = waits.call
    AND json_extract(step.payload, '$.runId') = waits.run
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
