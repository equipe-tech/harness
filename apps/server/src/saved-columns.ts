import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export const savedTables = (sql: SqlClient.SqlClient) =>
  sql<{
    readonly name: string
  }>`SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('threads', 'thread_events')
    UNION ALL SELECT 'threads.project' FROM pragma_table_info('threads') WHERE name = 'project'
    UNION ALL SELECT 'threads.read_sequence' FROM pragma_table_info('threads') WHERE name = 'read_sequence'
    UNION ALL SELECT 'threads.coordinator' FROM pragma_table_info('threads') WHERE name = 'coordinator'
    UNION ALL SELECT 'threads.account' FROM pragma_table_info('threads') WHERE name = 'account'
    UNION ALL SELECT 'threads.archived_at' FROM pragma_table_info('threads') WHERE name = 'archived_at'
    UNION ALL SELECT 'thread_events.recorded_at' FROM pragma_table_info('thread_events') WHERE name = 'recorded_at'`.pipe(
    Effect.map((rows) => ({
      threads: rows.some(({ name }) => name === 'threads'),
      events: rows.some(({ name }) => name === 'thread_events'),
      projects: rows.some(({ name }) => name === 'threads.project'),
      readSequence: rows.some(({ name }) => name === 'threads.read_sequence'),
      coordinator: rows.some(({ name }) => name === 'threads.coordinator'),
      account: rows.some(({ name }) => name === 'threads.account'),
      archived: rows.some(({ name }) => name === 'threads.archived_at'),
      recordedAt: rows.some(({ name }) => name === 'thread_events.recorded_at'),
    })),
  )

export const savedColumns = (
  sql: SqlClient.SqlClient,
  tables: Effect.Success<ReturnType<typeof savedTables>>,
) => ({
  project: tables.projects ? sql`COALESCE(t.project, t.cwd)` : sql`t.cwd`,
  readSequence: tables.readSequence ? sql`t.read_sequence` : sql`0`,
  coordinator: tables.coordinator ? sql`t.coordinator` : sql`NULL`,
  account: tables.account ? sql`t.account` : sql`NULL`,
  archivedAt: tables.archived ? sql`t.archived_at` : sql`NULL`,
  recordedAt: tables.recordedAt ? sql`recorded_at` : sql`NULL`,
})
