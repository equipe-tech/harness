import type { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export const markSavedThreadRead = (sql: SqlClient.SqlClient, id: ThreadId, sequence: number) =>
  Effect.gen(function* () {
    const eventTable = yield* sql`SELECT 1 FROM pragma_table_info('thread_events') LIMIT 1`
    const lastEvent = sql`(SELECT COALESCE(MAX(sequence), 0) FROM thread_events WHERE thread_id = ${id})`
    const latest = eventTable.length === 0 ? sql`0` : lastEvent

    const rows = yield* sql`
      UPDATE threads SET read_sequence = MAX(read_sequence, MIN(${sequence}, ${latest}))
      WHERE id = ${id} RETURNING id
    `

    return rows.length > 0
  })
