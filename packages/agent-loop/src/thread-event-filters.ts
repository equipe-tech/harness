import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import { runLifecycleTags } from './thread-status.ts'

export const eventTagCases = (tags: ReadonlyArray<ThreadEvent['_tag']>) =>
  tags.map((tag) => `WHEN '${tag}' THEN 1`).join(' ')

export const storedTagIn = (tags: ReadonlyArray<ThreadEvent['_tag']>) => `
  CASE WHEN json_valid(payload) THEN
    CASE json_extract(payload, '$._tag') ${eventTagCases(tags)}
      ELSE CASE WHEN json_extract(payload, '$._tag') IS NOT NULL THEN 0 END END
  END
`

const insertedTagIs = (cases: string) => `
  CASE WHEN json_valid(NEW.payload) THEN
    CASE json_extract(NEW.payload, '$._tag') ${cases} ELSE 0 END
  ELSE 1 END
`

export const insertedLifecycle = insertedTagIs(eventTagCases(runLifecycleTags))

export const insertedRunEvent = insertedTagIs(
  `WHEN 'RunCancelled' THEN json_type(NEW.payload, '$.afterEnd') IS NULL ${eventTagCases(
    runLifecycleTags.filter((tag) => tag !== 'RunCancelled'),
  )}`,
)

const lifecycleTagList = runLifecycleTags.map((tag) => `'${tag}'`).join(', ')

export const savedLifecycle = `CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') IN (${lifecycleTagList}) ELSE 1 END`

export const cancelledByUser = (
  payload: string,
) => `(json_extract(${payload}, '$._tag') = 'RunCancelled'
  AND json_type(${payload}, '$.source') IS NULL AND json_type(${payload}, '$.cause') IS NULL)`

export const savedAccepted =
  "CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'InputAccepted' END"

export const savedReceipt =
  "CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') IN ('InputQueued', 'QuestionAnswered') END"

export const lifecycleEvent = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment = sql`payload`,
) => sql`
  CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$._tag') IN (${sql.literal(lifecycleTagList)}) ELSE 1 END
`

export const runEvent = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment = sql`payload`,
) => sql`
  ${lifecycleEvent(sql, payload)}
  AND CASE WHEN json_valid(${payload}) THEN json_type(${payload}, '$.afterEnd') IS NULL ELSE 1 END
`

export const acceptedEvent = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment = sql`payload`,
) => sql`
  CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$._tag') = 'InputAccepted' END
`

export const eventTag = (sql: SqlClient.SqlClient) => sql`json_extract(payload, '$._tag')`

export const requestedEvent = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ThreadRequested' END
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

export const deliveredReport = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'BoardReportDelivered'
    AND json_type(payload, '$.text') = 'text'
    AND json_type(payload, '$.objective') = 'text' AND json_extract(payload, '$.objective') <> ''
    AND json_type(payload, '$.revision') = 'integer' AND json_extract(payload, '$.revision') > 0
    AND json_type(payload, '$.deliveryId') = 'text' AND json_extract(payload, '$.deliveryId') <> '' END
`

export const settledDelivery = storedTagIn([
  'InputWithdrawn',
  'ThreadRequestClosed',
  'ThreadNotificationSkipped',
])

export const deliverySettlement = (sql: SqlClient.SqlClient) => sql.literal(settledDelivery)

export const indexedEventSource = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  earlier: 'thread_events_cell_lifecycle' | 'thread_events_delivery_settled',
  currentFilter: Statement.Fragment,
  earlierFilter: Statement.Fragment,
) {
  const current = `${earlier}_case`

  const indexes = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'thread_events'
      AND name IN (${current}, ${earlier})
  `

  if (indexes.some(({ name }) => name === current)) {
    return sql`thread_events INDEXED BY ${sql(current)} WHERE ${currentFilter}`
  }

  if (indexes.length > 0) {
    return sql`thread_events INDEXED BY ${sql(earlier)} WHERE ${earlierFilter}`
  }

  return sql`thread_events WHERE ${currentFilter}`
})

export const settlementEvents = (sql: SqlClient.SqlClient) =>
  indexedEventSource(
    sql,
    'thread_events_delivery_settled',
    deliverySettlement(sql),
    sql`CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
      IN ('InputWithdrawn', 'ThreadRequestClosed', 'ThreadNotificationSkipped') END`,
  )
