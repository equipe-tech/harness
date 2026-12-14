import type { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { onFindError, onUpdateError, ThreadCatalogError } from './thread-catalog-error.ts'
import { storedThreadSettings, ThreadSettingsOpenRun } from './thread-settings.ts'

export type SavedProject = { readonly path: string; readonly name: string | null }

export const migrateSavedProjects = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`CREATE TABLE IF NOT EXISTS projects (path TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID`

    const columns = yield* sql<{
      readonly name: string
    }>`SELECT name FROM pragma_table_info('projects')`

    const named = (column: string) => columns.some(({ name }) => name === column)

    if (!named('name')) {
      yield* sql`ALTER TABLE projects ADD COLUMN name TEXT`
    }

    if (!named('removed_at')) {
      yield* sql`ALTER TABLE projects ADD COLUMN removed_at INTEGER`
    }
  })

export const storedProjects = (sql: SqlClient.SqlClient) => {
  const { ensureEditable } = storedThreadSettings(sql)

  return {
    list: sql<SavedProject>`
      SELECT path, name FROM projects WHERE removed_at IS NULL
      UNION SELECT COALESCE(project, cwd), NULL FROM threads
        WHERE COALESCE(project, cwd) NOT IN (SELECT path FROM projects)
      ORDER BY 1
    `.pipe(Effect.mapError(onFindError)),
    add: (path: string) =>
      sql<{ readonly name: string | null }>`
        INSERT INTO projects (path) VALUES (${path})
        ON CONFLICT (path) DO UPDATE SET removed_at = NULL
        RETURNING name
      `.pipe(
        Effect.map((rows) => rows[0]?.name ?? null),
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'create', cause })),
      ),
    rename: (path: string, name: string) =>
      sql`
        INSERT INTO projects (path, name) VALUES (${path}, ${name})
        ON CONFLICT (path) DO UPDATE SET name = excluded.name
      `.pipe(Effect.asVoid, Effect.mapError(onUpdateError)),
    restoreThreadProject: (id: ThreadId) =>
      sql`
        UPDATE projects SET removed_at = NULL
        WHERE removed_at IS NOT NULL
          AND path = (SELECT COALESCE(project, cwd) FROM threads WHERE id = ${id})
      `.pipe(Effect.asVoid, Effect.mapError(onUpdateError)),
    remove: (path: string, at: number) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const starting = yield* sql`
              SELECT 1 FROM thread_starts WHERE failure IS NULL AND json_extract(request, '$.project') = ${path} LIMIT 1
            `

            if (starting.length > 0) {
              return yield* new ThreadSettingsOpenRun()
            }

            const threads = yield* sql<{ readonly id: ThreadId }>`
              SELECT id FROM threads WHERE COALESCE(project, cwd) = ${path} ORDER BY id
            `

            yield* Effect.forEach(threads, ({ id }) => ensureEditable(id), { discard: true })

            yield* sql`
              INSERT INTO projects (path, removed_at) VALUES (${path}, ${at})
              ON CONFLICT (path) DO UPDATE SET removed_at = excluded.removed_at
            `
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === 'ThreadSettingsOpenRun' ? cause : onUpdateError(cause),
          ),
        ),
  }
}
