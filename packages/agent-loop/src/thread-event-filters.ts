import type { SqlClient, Statement } from 'effect/sql'

import { runLifecycleTags } from './thread-status.ts'

const lifecycleTagList = runLifecycleTags.map((tag) => `'${tag}'`).join(', ')

export const lifecycleEvent = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment = sql`payload`,
) => sql`
  CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$._tag') IN (${sql.literal(lifecycleTagList)}) ELSE 1 END
`

export const receiptEvent = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment = sql`payload`,
) => sql`
  CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$._tag') IN ('InputQueued', 'QuestionAnswered') END
`

export const assistantText = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ItemCompleted'
    AND json_extract(payload, '$.item._tag') = 'AssistantText'
    AND json_type(payload, '$.item.text') = 'text'
    AND json_type(payload, '$.runId') = 'text' AND json_extract(payload, '$.runId') <> ''
    AND json_type(payload, '$.responseId') = 'text' AND json_extract(payload, '$.responseId') <> '' END
`
