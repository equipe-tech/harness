import { ThreadId } from '@harness/contracts/ids'
import { RecordedAt } from '@harness/contracts/thread-event'
import { Array as Arr, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { assistantText, deliveredReport } from './thread-event-filters.ts'

export const messageFileReferences = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  variants: Arr.NonEmptyReadonlyArray<string>,
  useReportIndex: boolean,
) => {
  const candidates = Arr.dedupe(variants).map((value) => sql`instr(text, ${value}) > 0`)
  const reportIndex = useReportIndex ? sql`INDEXED BY thread_events_board_report` : sql``

  const select = SqlSchema.findAll({
    Request: ThreadId,
    Result: Schema.Struct({ text: Schema.String, startedAt: RecordedAt, recordedAt: RecordedAt }),
    execute: (id) => sql`
      SELECT text, recordedAt,
        (SELECT recorded_at FROM thread_events WHERE thread_id = ${id} AND sequence = 1) AS startedAt
      FROM (
        SELECT sequence, json_extract(payload, '$.item.text') AS text, recorded_at AS recordedAt
        FROM thread_events INDEXED BY thread_events_assistant_text
        WHERE thread_id = ${id} AND ${assistantText(sql)}
        UNION ALL
        SELECT sequence, json_extract(payload, '$.text'), recorded_at
        FROM thread_events ${reportIndex}
        WHERE thread_id = ${id} AND ${deliveredReport(sql)}
      )
      WHERE ${sql.or(candidates)}
      ORDER BY sequence DESC
    `,
  })

  return select(threadId)
}
