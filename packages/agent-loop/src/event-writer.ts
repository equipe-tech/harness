import { ThreadId } from '@harness/contracts/ids'
import { StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Clock, Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { storeEventPayload } from './stored-tool-output.ts'

export const eventWriter = (sql: SqlClient.SqlClient) => {
  const insert = SqlSchema.findOne({
    Request: Schema.Struct({
      threadId: ThreadId,
      event: StoredThreadEventData,
      recordedAt: Schema.Natural,
    }),
    Result: Schema.Struct({ sequence: ThreadSequence }),
    execute: ({ threadId, event, recordedAt }) => {
      const { payload, output } = storeEventPayload(event)

      return sql`
        INSERT INTO thread_events (thread_id, sequence, payload, recorded_at${output ? sql`, output_zstd` : sql``})
        SELECT ${threadId}, COALESCE(MAX(sequence), 0) + 1, ${payload}, ${recordedAt}${output ? sql`, ${output}` : sql``}
        FROM thread_events WHERE thread_id = ${threadId}
        RETURNING sequence
      `
    },
  })

  return Effect.fnUntraced(function* <Event extends ThreadEventData>(
    threadId: ThreadId,
    event: Event,
    at?: number,
  ) {
    const recordedAt = at ?? (yield* Clock.currentTimeMillis)
    const { sequence } = yield* insert({ threadId, event, recordedAt })

    return { ...event, sequence, recordedAt }
  })
}
