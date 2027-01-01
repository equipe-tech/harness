import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export const settlement = (payload: string) => `CASE WHEN json_valid(${payload}) THEN
    json_extract(${payload}, '$._tag') IN ('InputAccepted', 'InputWithdrawn') ELSE 1 END`

export const inputKey = (payload: string) =>
  `CASE WHEN json_valid(${payload}) THEN NULLIF(json_extract(${payload}, '$.inputId'), '') ELSE '' END`

const runEvent = `CASE WHEN json_valid(payload) THEN
    CASE json_extract(payload, '$._tag')
      WHEN 'InputAccepted' THEN 'Stop'
      WHEN 'QuestionAnswered' THEN 'Stop'
      WHEN 'RunEnded' THEN 'Stop'
      WHEN 'RunCancelled' THEN 'Stop'
      WHEN 'RunPaused' THEN 'Stop'
      WHEN 'ProviderAccountChanged' THEN 'Stop'
      WHEN 'QuestionAsked' THEN 'Question'
      ELSE CASE WHEN json_type(payload, '$.responseId') = 'text' THEN 'Response' END
    END
  END`

const responseText = `CASE WHEN json_valid(payload) THEN
    json_extract(payload, '$._tag') = 'ItemCompleted'
    AND json_extract(payload, '$.item._tag') = 'AssistantText' END`

const indexes = [
  {
    name: 'thread_events_input_settlement',
    definition: `CREATE INDEX thread_events_input_settlement ON thread_events
      (thread_id, ${inputKey('payload')}, sequence) WHERE ${settlement('payload')}`,
  },
  {
    name: 'thread_events_run_exchange',
    definition: `CREATE INDEX thread_events_run_exchange ON thread_events
      (thread_id, json_extract(payload, '$.runId'), ${runEvent}, sequence)
      WHERE ${runEvent} IS NOT NULL`,
  },
  {
    name: 'thread_events_response_text',
    definition: `CREATE INDEX thread_events_response_text ON thread_events
      (thread_id, json_extract(payload, '$.runId'), json_extract(payload, '$.responseId'), sequence)
      WHERE ${responseText}`,
  },
]

const missing = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const rows = yield* sql<{ readonly definition: string }>`
    SELECT sql AS definition FROM sqlite_schema
    WHERE type = 'index' AND tbl_name = 'thread_events' AND name IN ${sql.in(indexes.map(({ name }) => name))}
  `

  const saved = new Set(rows.map(({ definition }) => definition))

  return indexes.filter(({ definition }) => !saved.has(definition))
})

export const participantEventIndexesReady = (sql: SqlClient.SqlClient) =>
  Effect.map(missing(sql), (outdated) => outdated.length === 0)

export const installParticipantEventIndexes = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
) {
  for (const { name, definition } of yield* missing(sql)) {
    yield* sql`DROP INDEX IF EXISTS ${sql(name)}`

    yield* sql.unsafe(definition)
  }
})

export const inputSettlements = (sql: SqlClient.SqlClient) => sql`
  thread_events INDEXED BY thread_events_input_settlement WHERE ${sql.literal(settlement('payload'))}
`

export const runExchange = (
  sql: SqlClient.SqlClient,
  role: 'Stop' | 'Question' | 'Response',
) => sql`
  thread_events INDEXED BY thread_events_run_exchange WHERE ${sql.literal(runEvent)} = ${role}
`

export const responseItems = (sql: SqlClient.SqlClient) => sql`
  thread_events INDEXED BY thread_events_response_text WHERE ${sql.literal(responseText)}
`
