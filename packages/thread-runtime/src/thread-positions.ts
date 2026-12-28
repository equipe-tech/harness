import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export const topPosition = `MAX(
  CAST(unixepoch('subsec') * 1000 AS INTEGER),
  COALESCE((SELECT MAX(position) FROM threads), 0) + 1
)`

const lastActivity = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const projection = yield* sql`
    SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'thread_workspace_state'
  `

  if (projection.length) {
    return sql`(SELECT last_activity_at FROM thread_workspace_state WHERE thread_id = threads.id)`
  }

  const history = yield* sql`
    SELECT 1 FROM pragma_table_info('thread_events') WHERE name = 'recorded_at'
  `

  return history.length
    ? sql`(SELECT recorded_at FROM thread_events WHERE thread_id = threads.id ORDER BY sequence DESC LIMIT 1)`
    : sql`NULL`
})

const backfillPositions = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const latest = yield* lastActivity(sql)

  yield* sql`UPDATE threads SET position = COALESCE(pinned_at, ${latest}) WHERE coordinator IS NULL`
})

export const migrateThreadPositions = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  present: boolean,
) {
  if (!present) {
    yield* sql`ALTER TABLE threads ADD COLUMN position REAL`

    yield* backfillPositions(sql)
  }

  yield* sql`CREATE INDEX IF NOT EXISTS threads_position ON threads (position)`

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS place_new_thread AFTER INSERT ON threads
    WHEN NEW.coordinator IS NULL AND NEW.position IS NULL
    BEGIN
      UPDATE threads SET position =
        COALESCE((SELECT started_at FROM thread_starts WHERE id = NEW.id), ${sql.literal(topPosition)})
      WHERE id = NEW.id;
    END
  `

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS raise_thread AFTER UPDATE OF pinned_at, archived_at, lifecycle ON threads
    WHEN NEW.coordinator IS NULL AND (
      OLD.pinned_at IS NOT NEW.pinned_at OR
      (OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL) OR
      CASE WHEN json_valid(OLD.lifecycle) AND json_valid(NEW.lifecycle) THEN
        json_extract(OLD.lifecycle, '$.state') IN ('Completed', 'Snoozed')
        AND json_extract(NEW.lifecycle, '$.state') = 'Active'
      END
    )
    BEGIN
      UPDATE threads SET position = ${sql.literal(topPosition)} WHERE id = NEW.id;
    END
  `
})
