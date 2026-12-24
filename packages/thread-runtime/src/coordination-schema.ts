import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export const migrateCoordination = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  grouped: boolean,
) {
  if (!grouped) {
    yield* sql`ALTER TABLE threads ADD COLUMN thread_group TEXT`
  }

  yield* sql`CREATE TABLE IF NOT EXISTS coordination_settings (
    project TEXT PRIMARY KEY NOT NULL,
    enabled INTEGER NOT NULL,
    results INTEGER NOT NULL,
    manage INTEGER NOT NULL
  ) WITHOUT ROWID`

  yield* sql`CREATE TABLE IF NOT EXISTS coordination_recipients (
    project TEXT NOT NULL,
    target TEXT NOT NULL,
    PRIMARY KEY (project, target)
  ) WITHOUT ROWID`

  yield* sql`CREATE TABLE IF NOT EXISTS coordination_starts (
    target TEXT PRIMARY KEY NOT NULL,
    project TEXT NOT NULL,
    started_by TEXT NOT NULL,
    granted INTEGER NOT NULL
  ) WITHOUT ROWID`

  yield* sql`CREATE INDEX IF NOT EXISTS coordination_senders ON coordination_starts (started_by, project)`

  yield* sql`CREATE TRIGGER IF NOT EXISTS forget_thread_coordination AFTER DELETE ON threads
    BEGIN
      DELETE FROM coordination_recipients WHERE project = COALESCE(OLD.project, OLD.cwd) AND target = OLD.id;
      DELETE FROM coordination_starts WHERE target = OLD.id;
      UPDATE coordination_starts SET granted = 0 WHERE started_by = OLD.id;
    END`
})

export const revokeCoordination = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string,
) {
  yield* sql`DELETE FROM coordination_settings WHERE project = ${project}`

  yield* sql`DELETE FROM coordination_recipients WHERE project = ${project}`

  yield* sql`UPDATE coordination_starts SET granted = 0 WHERE project = ${project}`
})
