import type { ThreadId } from '@harness/contracts/ids'
import { Data, Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { onFindError, onUpdateError, ThreadCatalogError } from './thread-catalog-error.ts'
import { storedThreadSettings, ThreadSettingsOpenRun } from './thread-settings.ts'

export type SavedProject = { readonly path: string; readonly name: string | null }

export class ProjectHasFailedStart extends Data.TaggedError('ProjectHasFailedStart') {}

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

export const storedProjects = (sql: SqlClient.SqlClient, reader = sql) => {
  const { ensureEditable } = storedThreadSettings(sql)

  const removedProject = (id: ThreadId) =>
    reader`
      SELECT 1 FROM projects WHERE removed_at IS NOT NULL
        AND path = (SELECT COALESCE(project, cwd) FROM threads WHERE id = ${id})
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => true),
    )

  return {
    includes: (path: string) =>
      sql`
        SELECT 1 WHERE COALESCE(
          (SELECT removed_at IS NULL FROM projects WHERE path = ${path}),
          EXISTS (SELECT 1 FROM threads WHERE project = ${path})
          OR EXISTS (SELECT 1 FROM threads WHERE project IS NULL AND cwd = ${path})
        )
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(onFindError),
      ),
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
      Effect.when(
        sql`
        UPDATE projects SET removed_at = NULL
        WHERE removed_at IS NOT NULL
          AND path = (SELECT COALESCE(project, cwd) FROM threads WHERE id = ${id})
      `,
        removedProject(id),
      ).pipe(Effect.asVoid, Effect.mapError(onUpdateError)),
    remove: (path: string, at: number) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [start] = yield* sql`
              SELECT failure FROM thread_starts WHERE json_extract(request, '$.project') = ${path}
              ORDER BY failure IS NOT NULL LIMIT 1
            `

            if (start?.failure === null) {
              return yield* new ThreadSettingsOpenRun()
            }

            if (start) {
              return yield* new ProjectHasFailedStart()
            }

            const threads = yield* sql<{ readonly id: ThreadId }>`
              SELECT id FROM threads WHERE COALESCE(project, cwd) = ${path} ORDER BY id
            `

            yield* Effect.forEach(threads, ({ id }) => ensureEditable(id), { discard: true })

            yield* sql`
              INSERT INTO projects (path, removed_at) VALUES (${path}, ${at})
              ON CONFLICT (path) DO UPDATE SET removed_at = excluded.removed_at
            `

            yield* sql`INSERT INTO memory_settings (scope, version, enabled, history, workers)
              VALUES (${path}, ${crypto.randomUUID()}, 0, 'Private', 0)
              ON CONFLICT (scope) DO UPDATE SET version = excluded.version, enabled = excluded.enabled,
                history = excluded.history, workers = excluded.workers`
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === 'ThreadSettingsOpenRun' || cause._tag === 'ProjectHasFailedStart'
              ? cause
              : onUpdateError(cause),
          ),
        ),
  }
}
