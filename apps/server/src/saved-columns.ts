import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export const savedTables = (sql: SqlClient.SqlClient) =>
  sql<{
    readonly name: string
  }>`SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('threads', 'thread_events')
    UNION ALL SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'thread_events_lifecycle'
    UNION ALL SELECT 'threads.project' FROM pragma_table_info('threads') WHERE name = 'project'
    UNION ALL SELECT 'threads.read_sequence' FROM pragma_table_info('threads') WHERE name = 'read_sequence'
    UNION ALL SELECT 'threads.coordinator' FROM pragma_table_info('threads') WHERE name = 'coordinator'
    UNION ALL SELECT 'threads.account' FROM pragma_table_info('threads') WHERE name = 'account'
    UNION ALL SELECT 'threads.archived_at' FROM pragma_table_info('threads') WHERE name = 'archived_at'
    UNION ALL SELECT 'thread_events.recorded_at' FROM pragma_table_info('thread_events') WHERE name = 'recorded_at'
    UNION ALL SELECT 'projects.name' FROM pragma_table_info('projects') WHERE name = 'name'
    UNION ALL SELECT 'threads.title' FROM pragma_table_info('threads') WHERE name = 'title'
    UNION ALL SELECT 'threads.pinned_at' FROM pragma_table_info('threads') WHERE name = 'pinned_at'
    UNION ALL SELECT 'projects.removed_at' FROM pragma_table_info('projects') WHERE name = 'removed_at'`.pipe(
    Effect.map((rows) => ({
      threads: rows.some(({ name }) => name === 'threads'),
      events: rows.some(({ name }) => name === 'thread_events'),
      lifecycleIndex: rows.some(({ name }) => name === 'thread_events_lifecycle'),
      projects: rows.some(({ name }) => name === 'threads.project'),
      readSequence: rows.some(({ name }) => name === 'threads.read_sequence'),
      coordinator: rows.some(({ name }) => name === 'threads.coordinator'),
      account: rows.some(({ name }) => name === 'threads.account'),
      archived: rows.some(({ name }) => name === 'threads.archived_at'),
      recordedAt: rows.some(({ name }) => name === 'thread_events.recorded_at'),
      projectNames: rows.some(({ name }) => name === 'projects.name'),
      titles: rows.some(({ name }) => name === 'threads.title'),
      pins: rows.some(({ name }) => name === 'threads.pinned_at'),
      removals: rows.some(({ name }) => name === 'projects.removed_at'),
    })),
  )

export const savedColumns = (
  sql: SqlClient.SqlClient,
  tables: Effect.Success<ReturnType<typeof savedTables>>,
) => {
  const project = tables.projects ? sql`COALESCE(t.project, t.cwd)` : sql`t.cwd`
  const unset = sql`NULL`

  const saved = (present: boolean, column: string) => (present ? sql.unsafe(column) : unset)

  return {
    project,
    projectName: tables.projectNames
      ? sql`(SELECT p.name FROM projects p WHERE p.path = ${project})`
      : unset,
    readSequence: tables.readSequence ? sql`t.read_sequence` : sql`0`,
    coordinator: saved(tables.coordinator, 't.coordinator'),
    account: saved(tables.account, 't.account'),
    archivedAt: saved(tables.archived, 't.archived_at'),
    recordedAt: saved(tables.recordedAt, 'recorded_at'),
    savedTitle: saved(tables.titles, 't.title'),
    pinnedAt: saved(tables.pins, 't.pinned_at'),
    listed: tables.removals
      ? sql`NOT EXISTS (SELECT 1 FROM projects p WHERE p.path = ${project} AND p.removed_at IS NOT NULL)`
      : sql`1`,
  }
}
