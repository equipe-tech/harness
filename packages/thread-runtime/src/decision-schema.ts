import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { migrateObservations } from './decision-observations.ts'

const addedColumns = {
  applies_when: 'TEXT',
  notify_origin: 'INTEGER NOT NULL DEFAULT 0',
}

const addMissingColumns = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const existing = yield* sql<{
    readonly name: string
  }>`SELECT name FROM pragma_table_info('project_decisions')`

  for (const [name, type] of Object.entries(addedColumns)) {
    if (!existing.some((column) => column.name === name)) {
      yield* sql`ALTER TABLE project_decisions ADD COLUMN ${sql.literal(`${name} ${type}`)}`
    }
  }
})

export const migrateDecisions = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`CREATE TABLE IF NOT EXISTS decision_projects (
    project TEXT PRIMARY KEY, version TEXT NOT NULL, since INTEGER NOT NULL DEFAULT 0,
    next_number INTEGER NOT NULL DEFAULT 1
  ) WITHOUT ROWID`

  const [legacy] =
    yield* sql`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='decision_settings'`

  if (legacy) {
    yield* sql`DROP TRIGGER IF EXISTS suspend_observer`

    yield* sql`DROP TRIGGER IF EXISTS disable_observer`

    yield* sql`DROP TRIGGER IF EXISTS detach_decision_sources`

    yield* sql`INSERT INTO decision_projects(project, version, next_number)
      SELECT project, version, next_number FROM decision_settings`

    yield* sql`DROP TABLE decision_settings`
  }

  yield* sql`CREATE TABLE IF NOT EXISTS project_decisions (
    project TEXT NOT NULL, number INTEGER NOT NULL, choice TEXT NOT NULL,
    instead TEXT, why TEXT, applies_when TEXT, replaces INTEGER, retired INTEGER NOT NULL DEFAULT 0,
    notify_origin INTEGER NOT NULL DEFAULT 0,
    thread_id TEXT, sequence INTEGER, revision INTEGER, created_at INTEGER NOT NULL,
    PRIMARY KEY(project, number)
  ) WITHOUT ROWID`

  yield* addMissingColumns(sql)

  yield* sql`CREATE INDEX IF NOT EXISTS decision_sources ON project_decisions(thread_id)
    WHERE thread_id IS NOT NULL`

  yield* sql`CREATE TRIGGER IF NOT EXISTS detach_decision_sources AFTER DELETE ON threads
    BEGIN
      UPDATE decision_projects SET version=lower(hex(randomblob(16)))
        WHERE project IN (SELECT project FROM project_decisions WHERE thread_id=OLD.id);
      UPDATE project_decisions SET thread_id=NULL, sequence=NULL, revision=NULL WHERE thread_id=OLD.id;
    END`

  yield* migrateObservations(sql)
})
