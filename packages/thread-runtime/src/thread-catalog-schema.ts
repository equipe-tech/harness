import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { migrateThreadArchives } from './thread-archives.ts'
import { migrateWorkspaceSettings } from './workspace-settings.ts'

export const migrateThreadCatalog = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const schemaReady = sql`
      SELECT 1
      WHERE (SELECT COUNT(*) FROM pragma_table_info('threads') WHERE name IN ('project', 'origin_input', 'read_sequence', 'coordinator', 'account', 'archived_at')) = 6
        AND NOT EXISTS (SELECT 1 FROM pragma_table_info('threads') WHERE name = 'tool_mode')
        AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('projects', 'reclaimed_worktrees', 'discarded_worktrees', 'workspace_settings')) = 4
        AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'threads_origin_input')
    `.pipe(Effect.map((rows) => rows.length > 0))

    if (!(yield* schemaReady)) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          if (yield* schemaReady) {
            return
          }

          yield* sql`
            CREATE TABLE IF NOT EXISTS threads (
              id TEXT PRIMARY KEY NOT NULL,
              cwd TEXT NOT NULL,
              system_prompt TEXT NOT NULL,
              model TEXT NOT NULL,
              thinking TEXT NOT NULL,
              speed TEXT NOT NULL
            ) WITHOUT ROWID
          `

          yield* sql`CREATE TABLE IF NOT EXISTS projects (path TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID`

          const columns = yield* sql<{
            readonly name: string
          }>`SELECT name FROM pragma_table_info('threads')`

          const named = (name: string) => columns.some((column) => column.name === name)

          if (!named('project')) {
            yield* sql`ALTER TABLE threads ADD COLUMN project TEXT`
          }

          if (!named('origin_input')) {
            yield* sql`ALTER TABLE threads ADD COLUMN origin_input TEXT`
          }

          if (!named('read_sequence')) {
            yield* sql`ALTER TABLE threads ADD COLUMN read_sequence INTEGER NOT NULL DEFAULT 0`
          }

          if (!named('coordinator')) {
            yield* sql`ALTER TABLE threads ADD COLUMN coordinator TEXT`
          }

          if (!named('account')) {
            yield* sql`ALTER TABLE threads ADD COLUMN account TEXT`
          }

          yield* migrateThreadArchives(sql, named('archived_at'))

          yield* migrateWorkspaceSettings(sql)

          if (named('tool_mode')) {
            yield* sql`ALTER TABLE threads DROP COLUMN tool_mode`
          }

          yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS threads_origin_input ON threads (origin_input)`
        }),
      )
    }
  })
