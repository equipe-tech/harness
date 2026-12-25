import { activateLifecycle } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import { Clock, Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export const wakeDue = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const now = yield* Clock.currentTimeMillis

  const rows = yield* sql<{ readonly id: ThreadId }>`
    UPDATE threads SET lifecycle = ${activateLifecycle(sql, sql`${now}`)}
    WHERE coordinator IS NULL AND archived_at IS NULL AND read_only = 0 AND json_valid(lifecycle)
      AND json_extract(lifecycle, '$.state') = 'Snoozed'
      AND json_extract(lifecycle, '$.until') <= ${now}
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = threads.id)
      AND NOT EXISTS (
        SELECT 1 FROM projects WHERE path = COALESCE(threads.project, threads.cwd) AND removed_at IS NOT NULL
      )
    RETURNING id
  `

  return rows.map(({ id }) => id)
})
