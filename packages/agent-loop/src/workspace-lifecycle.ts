import type { SqlClient, Statement } from 'effect/sql'

const maxSafeInteger = String(Number.MAX_SAFE_INTEGER)

export const isTerminal = (sql: SqlClient.SqlClient, payload: Statement.Fragment) => sql`
  CASE WHEN json_valid(${payload}) AND json_extract(${payload}, '$._tag') IN ('RunEnded', 'RunCancelled') THEN 1 ELSE 0 END
`

const validTime = (sql: SqlClient.SqlClient, column: Statement.Fragment) => sql`
  (${column} IS NULL OR (typeof(${column}) = 'integer' AND ${column} BETWEEN 0 AND ${sql.literal(maxSafeInteger)}))
`

export const safeTime = (sql: SqlClient.SqlClient, column: Statement.Fragment) => sql`
  CASE WHEN typeof(${column}) = 'integer' AND ${column} BETWEEN 0 AND ${sql.literal(maxSafeInteger)} THEN ${column} END
`

const nonEmptyText = (sql: SqlClient.SqlClient, payload: Statement.Fragment, path: string) => sql`
  COALESCE(json_type(${payload}, ${sql.literal(`'${path}'`)}) = 'text' AND json_extract(${payload}, ${sql.literal(`'${path}'`)}) <> '', 0)
`

export const isCleanRunEnded = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment,
  recordedAt: Statement.Fragment,
) => sql`
  (json_valid(${payload}) AND json_extract(${payload}, '$._tag') = 'RunEnded'
    AND ${nonEmptyText(sql, payload, '$.runId')}
    AND json_type(${payload}, '$.failure') IS NULL
    AND ${validTime(sql, recordedAt)})
`

export const isCleanRunCancelled = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment,
  recordedAt: Statement.Fragment,
) => sql`
  (json_valid(${payload}) AND json_extract(${payload}, '$._tag') = 'RunCancelled'
    AND ${nonEmptyText(sql, payload, '$.runId')}
    AND ${validTime(sql, recordedAt)})
`

export const isCleanInputAccepted = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment,
  recordedAt: Statement.Fragment,
) => sql`
  (json_valid(${payload}) AND json_extract(${payload}, '$._tag') = 'InputAccepted'
    AND ${nonEmptyText(sql, payload, '$.runId')}
    AND ${nonEmptyText(sql, payload, '$.inputId')}
    AND ${validTime(sql, recordedAt)})
`

const isCleanTaskEvent = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment,
  recordedAt: Statement.Fragment,
) => sql`
  (json_valid(${payload}) AND ${validTime(sql, recordedAt)} AND ${nonEmptyText(sql, payload, '$.runId')} AND (
    (json_extract(${payload}, '$._tag') = 'TaskDelegated'
      AND ${nonEmptyText(sql, payload, '$.toolCallId')}
      AND ${nonEmptyText(sql, payload, '$.worker')}
      AND ${nonEmptyText(sql, payload, '$.task')}
      AND json_type(${payload}, '$.settings') IS NULL
      AND json_type(${payload}, '$.account') IS NULL)
    OR (json_extract(${payload}, '$._tag') = 'TaskFinished'
      AND ${nonEmptyText(sql, payload, '$.toolCallId')})
  ))
`

export const isCleanLifecycle = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment,
  recordedAt: Statement.Fragment,
) => sql`
  (CASE WHEN ${isCleanRunEnded(sql, payload, recordedAt)}
    OR ${isCleanRunCancelled(sql, payload, recordedAt)}
    OR ${isCleanInputAccepted(sql, payload, recordedAt)}
    OR ${isCleanTaskEvent(sql, payload, recordedAt)} THEN 1 ELSE 0 END)
`
