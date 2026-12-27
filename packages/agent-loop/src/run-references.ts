import type { RunId, ThreadId } from '@harness/contracts/ids'
import { Mentions, writtenReferences } from '@harness/contracts/mention'
import type { Mention } from '@harness/contracts/mention'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { acceptedEvent, receiptEvent } from './thread-event-filters.ts'
import { workerInputPrefixes } from './worker-input-id.ts'

const batchSize = 16

const decodeInputs = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      sequence: Schema.Natural,
      input: Schema.fromJsonString(Schema.Struct({ text: Schema.String, mentions: Mentions })),
    }),
  ),
)

const candidates = (sql: SqlClient.SqlClient, caller: ThreadId, run: RunId, before: number) => sql`
  SELECT a.sequence, q.payload AS input
  FROM thread_events a INDEXED BY thread_events_accepted_run
  CROSS JOIN thread_events q INDEXED BY thread_events_input_receipt
  WHERE a.thread_id = ${caller} AND ${acceptedEvent(sql, sql`a.payload`)}
    AND json_extract(a.payload, '$.runId') = ${run} AND a.sequence < ${before}
    AND q.thread_id = a.thread_id AND ${receiptEvent(sql, sql`q.payload`)}
    AND json_extract(q.payload, '$.inputId') = json_extract(a.payload, '$.inputId')
    AND q.sequence < a.sequence AND json_extract(q.payload, '$._tag') = 'InputQueued'
    AND json_type(q.payload, '$.inputId') = 'text' AND json_extract(q.payload, '$.inputId') <> ''
    AND json_type(q.payload, '$.continuation') IS NULL
    AND json_type(q.payload, '$.origin') IS NULL
    AND ${sql.and(workerInputPrefixes.map((prefix) => sql`instr(json_extract(q.payload, '$.inputId'), ${prefix}) <> 1`))}
    AND (json_array_length(q.payload, '$.mentions') > 0 OR instr(json_extract(q.payload, '$.text'), '[[') > 0)
  ORDER BY a.sequence DESC LIMIT ${batchSize}
`

export const referencesInRun = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  caller: ThreadId,
  run: RunId,
  group: string | null,
  source?: ThreadId,
) {
  const matches = ({ target }: Mention) =>
    (target._tag === 'Thread' && target.thread === source) ||
    (target._tag === 'Group' && target.group === group)

  let before = Number.MAX_SAFE_INTEGER

  while (true) {
    const rows = yield* decodeInputs(yield* candidates(sql, caller, run, before))

    for (const {
      sequence,
      input: { text, mentions },
    } of rows) {
      if (mentions.some(matches) || writtenReferences(text, mentions).some(matches)) {
        return true
      }

      before = sequence
    }

    if (rows.length < batchSize) {
      return false
    }
  }
})
