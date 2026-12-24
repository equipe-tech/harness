import { activateLifecycle, ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import { Clock, Effect, Layer } from 'effect'
import type { SqlClient } from 'effect/sql'

import { migrateThreadCatalog } from './thread-catalog-schema.ts'

export const ensureLifecycleSchema = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  database: string,
  changing: boolean,
) {
  const ready = yield* sql`
    SELECT 1 FROM sqlite_schema
    WHERE (type = 'trigger' AND name IN ('wake_thread_lifecycle', 'touch_thread_lifecycle'))
      OR (type = 'index' AND name = 'thread_events_delivery_settled')
  `

  if (ready.length === 3) {
    return
  }

  yield* migrateThreadCatalog(sql)

  if (
    !changing &&
    !(yield* sql`SELECT 1 FROM threads WHERE lifecycle IS NOT NULL LIMIT 1`).length
  ) {
    return
  }

  yield* Layer.build(ThreadStore.sqlite(database)).pipe(Effect.scoped)
})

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
