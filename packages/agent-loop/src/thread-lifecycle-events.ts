import { Effect } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import { lifecycleEvent } from './thread-event-filters.ts'

export const activateLifecycle = (sql: SqlClient.SqlClient, at: Statement.Fragment) => sql`
  json_set(json_remove(lifecycle, '$.reason', '$.until', '$.wakeOnResult', '$.interruptedSequence'),
    '$.state', 'Active', '$.revision', lower(hex(randomblob(16))), '$.at', ${at})
`

const installWake = (sql: SqlClient.SqlClient) => sql`
  CREATE TRIGGER IF NOT EXISTS wake_thread_lifecycle AFTER INSERT ON thread_events
  WHEN EXISTS (
    SELECT 1 FROM threads WHERE id = NEW.thread_id AND archived_at IS NULL
      AND coordinator IS NULL AND json_valid(lifecycle)
      AND json_extract(lifecycle, '$.state') IN ('Snoozed', 'Completed')
  )
  BEGIN
    UPDATE threads SET lifecycle = ${activateLifecycle(sql, sql`COALESCE(NEW.recorded_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))`)}
    WHERE id = NEW.thread_id AND CASE WHEN json_valid(NEW.payload) THEN
      json_extract(NEW.payload, '$._tag') IN (
        'InputQueued', 'InputAccepted', 'QuestionAsked', 'QuestionAnswered', 'RunPaused'
      ) OR (json_extract(NEW.payload, '$._tag') = 'RunEnded' AND (
        json_type(NEW.payload, '$.failure') IS NOT NULL OR json_extract(lifecycle, '$.wakeOnResult') = 1
      ))
    END;
  END
`

export const installLifecycleEvents = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const catalog = yield* sql`
    SELECT 1 FROM pragma_table_info('threads') WHERE name IN ('lifecycle', 'lifecycle_touched_at')
  `

  if (catalog.length !== 2) {
    return
  }

  yield* installWake(sql)

  const terminalRead = sql`
    EXISTS (
      SELECT 1 FROM thread_events
      WHERE thread_id = NEW.id AND sequence > OLD.read_sequence AND sequence <= NEW.read_sequence
        AND ${lifecycleEvent(sql)} AND json_extract(payload, '$._tag') IN ('RunEnded', 'RunCancelled')
    )
  `

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS touch_thread_lifecycle
    AFTER UPDATE OF read_sequence, pinned_at, archived_at ON threads
    WHEN NEW.coordinator IS NULL AND (
      (OLD.pinned_at IS NOT NULL AND NEW.pinned_at IS NULL) OR
      (OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL) OR
      (NEW.read_sequence > OLD.read_sequence AND ${terminalRead})
    )
    BEGIN
      UPDATE threads SET lifecycle_touched_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
      WHERE id = NEW.id;
    END
  `
})
