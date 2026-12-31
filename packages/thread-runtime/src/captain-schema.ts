import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export const captainsReady = (sql: SqlClient.SqlClient) => sql`
  (SELECT COUNT(*) FROM pragma_table_info('threads') WHERE name IN ('captain', 'from_captain')) = 2
  AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'appointed_captain')
  AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('standing_orders', 'run_orders')) = 2
  AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'trigger' AND name IN ('end_captain_appointment', 'forget_run_orders')) = 2
`

export const migrateCaptains = (sql: SqlClient.SqlClient, named: (column: string) => boolean) =>
  Effect.gen(function* () {
    if (!named('captain')) {
      yield* sql`ALTER TABLE threads ADD COLUMN captain TEXT CHECK (captain IN ('Appointed', 'Former'))`
    }

    if (!named('from_captain')) {
      yield* sql`ALTER TABLE threads ADD COLUMN from_captain INTEGER NOT NULL DEFAULT 0`
    }

    yield* sql`
      CREATE UNIQUE INDEX IF NOT EXISTS appointed_captain ON threads (COALESCE(project, cwd))
      WHERE captain = 'Appointed'
    `

    yield* sql`
      CREATE TABLE IF NOT EXISTS standing_orders (
        project TEXT PRIMARY KEY NOT NULL,
        text TEXT NOT NULL,
        revision INTEGER NOT NULL,
        saved_at INTEGER NOT NULL
      ) WITHOUT ROWID
    `

    yield* sql`
      CREATE TABLE IF NOT EXISTS run_orders (
        thread_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        text TEXT NOT NULL,
        PRIMARY KEY (thread_id, run_id)
      ) WITHOUT ROWID
    `

    yield* sql`
      CREATE TRIGGER IF NOT EXISTS end_captain_appointment AFTER UPDATE OF archived_at ON threads
      WHEN NEW.archived_at IS NOT NULL AND NEW.captain = 'Appointed'
      BEGIN
        UPDATE threads SET captain = 'Former' WHERE id = NEW.id;
      END
    `

    yield* sql`
      CREATE TRIGGER IF NOT EXISTS forget_run_orders AFTER DELETE ON threads
      BEGIN
        DELETE FROM run_orders WHERE thread_id = OLD.id;
      END
    `
  })
