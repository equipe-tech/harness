import { ThreadId } from '@harness/contracts/ids'
import { RecordedAt, StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

export const EventPayload = Schema.fromJsonString(StoredThreadEventData)

export const EventRow = Schema.Struct({
  sequence: ThreadSequence,
  recordedAt: RecordedAt,
  payload: EventPayload,
})

export const toEvent = ({ sequence, payload, recordedAt }: typeof EventRow.Type): ThreadEvent => ({
  ...payload,
  sequence,
  recordedAt,
})

export const readSavedHistory = (sql: SqlClient.SqlClient) => {
  const select = SqlSchema.findAll({
    Request: ThreadId,
    Result: EventRow,
    execute: (threadId) => sql`
      SELECT sequence, payload, recorded_at AS recordedAt
      FROM thread_events WHERE thread_id = ${threadId} ORDER BY sequence
    `,
  })

  return (threadId: ThreadId) => Effect.map(select(threadId), (rows) => rows.map(toEvent))
}
