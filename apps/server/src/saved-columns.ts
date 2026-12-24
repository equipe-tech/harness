import { workspaceStateTriggers, workspaceWaitIndex } from '@harness/agent-loop/thread-store'
import { Effect } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

export const savedTables = (sql: SqlClient.SqlClient) =>
  sql<{
    readonly name: string
  }>`SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('threads', 'thread_events', 'thread_starts', 'thread_workspace_state', 'thread_quota_resumes', 'provider_quota')
    UNION ALL SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN ('thread_events_lifecycle', ${workspaceWaitIndex})
    UNION ALL SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'thread_events' AND name IN ${sql.in(workspaceStateTriggers)}
    UNION ALL SELECT 'thread_workspace_state.' || name FROM pragma_table_info('thread_workspace_state') WHERE name IN ('last_terminal', 'last_sequence')
    UNION ALL SELECT 'thread_starts.revision' FROM pragma_table_info('thread_starts') WHERE name = 'revision'
    UNION ALL SELECT 'threads.project' FROM pragma_table_info('threads') WHERE name = 'project'
    UNION ALL SELECT 'threads.read_sequence' FROM pragma_table_info('threads') WHERE name = 'read_sequence'
    UNION ALL SELECT 'threads.coordinator' FROM pragma_table_info('threads') WHERE name = 'coordinator'
    UNION ALL SELECT 'threads.account' FROM pragma_table_info('threads') WHERE name = 'account'
    UNION ALL SELECT 'threads.archived_at' FROM pragma_table_info('threads') WHERE name = 'archived_at'
    UNION ALL SELECT 'threads.read_only' FROM pragma_table_info('threads') WHERE name = 'read_only'
    UNION ALL SELECT 'thread_events.recorded_at' FROM pragma_table_info('thread_events') WHERE name = 'recorded_at'
    UNION ALL SELECT 'projects.name' FROM pragma_table_info('projects') WHERE name = 'name'
    UNION ALL SELECT 'threads.title' FROM pragma_table_info('threads') WHERE name = 'title'
    UNION ALL SELECT 'threads.pinned_at' FROM pragma_table_info('threads') WHERE name = 'pinned_at'
    UNION ALL SELECT 'threads.thread_group' FROM pragma_table_info('threads') WHERE name = 'thread_group'
    UNION ALL SELECT 'threads.lifecycle' FROM pragma_table_info('threads') WHERE name = 'lifecycle'
    UNION ALL SELECT 'projects.removed_at' FROM pragma_table_info('projects') WHERE name = 'removed_at'`.pipe(
    Effect.map((rows) => {
      const names = new Set(rows.map(({ name }) => name))

      return {
        threads: names.has('threads'),
        resumes: names.has('thread_quota_resumes'),
        quotas: names.has('provider_quota'),
        starts: names.has('thread_starts'),
        startRevision: names.has('thread_starts.revision'),
        events: names.has('thread_events'),
        lifecycleIndex: names.has('thread_events_lifecycle'),
        waitIndex: names.has(workspaceWaitIndex),
        workspaceState:
          names.has('thread_workspace_state') &&
          names.has('thread_workspace_state.last_terminal') &&
          names.has('thread_workspace_state.last_sequence') &&
          workspaceStateTriggers.every((trigger) => names.has(trigger)),
        projects: names.has('threads.project'),
        readSequence: names.has('threads.read_sequence'),
        coordinator: names.has('threads.coordinator'),
        account: names.has('threads.account'),
        archived: names.has('threads.archived_at'),
        readOnly: names.has('threads.read_only'),
        recordedAt: names.has('thread_events.recorded_at'),
        projectNames: names.has('projects.name'),
        titles: names.has('threads.title'),
        pins: names.has('threads.pinned_at'),
        groups: names.has('threads.thread_group'),
        lifecycle: names.has('threads.lifecycle'),
        removals: names.has('projects.removed_at'),
      }
    }),
  )

export const savedColumns = (
  sql: SqlClient.SqlClient,
  tables: Effect.Success<ReturnType<typeof savedTables>>,
) => {
  const project = tables.projects ? sql`COALESCE(t.project, t.cwd)` : sql`t.cwd`
  const unset = sql`NULL`

  const saved = (present: boolean, column: string) => (present ? sql.unsafe(column) : unset)

  const projectFields = (path: Statement.Fragment) => ({
    projectName: tables.projectNames
      ? sql`(SELECT p.name FROM projects p WHERE p.path = ${path})`
      : unset,
    listed: tables.removals
      ? sql`NOT EXISTS (SELECT 1 FROM projects p WHERE p.path = ${path} AND p.removed_at IS NOT NULL)`
      : sql`1`,
  })

  return {
    project,
    ...projectFields(project),
    start: projectFields(sql`json_extract(s.request, '$.project')`),
    readSequence: tables.readSequence ? sql`t.read_sequence` : sql`0`,
    resume: tables.resumes
      ? sql`(SELECT job FROM thread_quota_resumes WHERE thread_id = t.id)`
      : unset,
    coordinator: saved(tables.coordinator, 't.coordinator'),
    account: saved(tables.account, 't.account'),
    archivedAt: saved(tables.archived, 't.archived_at'),
    readOnly: saved(tables.readOnly, 't.read_only'),
    recordedAt: saved(tables.recordedAt, 'recorded_at'),
    savedTitle: saved(tables.titles, 't.title'),
    pinnedAt: saved(tables.pins, 't.pinned_at'),
    threadGroup: saved(tables.groups, 't.thread_group'),
    lifecycle: saved(tables.lifecycle, 't.lifecycle'),
  }
}
