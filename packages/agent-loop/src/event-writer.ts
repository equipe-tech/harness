import { ThreadId } from '@harness/contracts/ids'
import { StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Clock, Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

export const eventWriter = (sql: SqlClient.SqlClient) => {
  const insert = SqlSchema.findOne({
    Request: Schema.Struct({
      threadId: ThreadId,
      payload: Schema.fromJsonString(StoredThreadEventData),
      recordedAt: Schema.Natural,
    }),
    Result: Schema.Struct({ sequence: ThreadSequence }),
    execute: ({ threadId, payload, recordedAt }) => sql`
      INSERT INTO thread_events (thread_id, sequence, payload, recorded_at)
      SELECT ${threadId}, COALESCE(MAX(sequence), 0) + 1, ${payload}, ${recordedAt}
      FROM thread_events WHERE thread_id = ${threadId}
      RETURNING sequence
    `,
  })

  return Effect.fnUntraced(function* <Event extends ThreadEventData>(
    threadId: ThreadId,
    event: Event,
  ) {
    const recordedAt = yield* Clock.currentTimeMillis
    const { sequence } = yield* insert({ threadId, payload: event, recordedAt })

    return { ...event, sequence, recordedAt }
  })
}
