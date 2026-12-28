import type { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { readHistoryRows } from './saved-thread-history.ts'
import type { SavedRow } from './saved-thread-history.ts'
import { acceptedEvent, receiptEvent } from './thread-event-filters.ts'

export const readRunInputs = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  run: RunId,
  through: number,
) {
  const accepted = sql`
    thread_events a INDEXED BY thread_events_accepted_run
    WHERE a.thread_id = ${thread} AND ${acceptedEvent(sql, sql`a.payload`)}
      AND json_extract(a.payload, '$.runId') = ${run} AND a.sequence <= ${through}
  `

  const rows = yield* sql<SavedRow>`
    SELECT a.sequence, a.payload, a.output_zstd, a.recorded_at AS recordedAt FROM ${accepted}
    UNION ALL
    SELECT q.sequence, q.payload, q.output_zstd, q.recorded_at AS recordedAt
    FROM thread_events q INDEXED BY thread_events_input_receipt
    WHERE q.thread_id = ${thread} AND ${receiptEvent(sql, sql`q.payload`)}
      AND json_extract(q.payload, '$.inputId') IN (SELECT json_extract(a.payload, '$.inputId') FROM ${accepted})
      AND q.sequence <= ${through}
    ORDER BY sequence
  `

  return (yield* readHistoryRows(rows, 0)).events
})
