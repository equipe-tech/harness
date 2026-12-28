import { heldWaitsSql } from '@harness/agent-loop/background-waits'
import { derivedNamesSql, savedNamesSql } from '@harness/agent-loop/request-waits'
import { threadStartGroupSql } from '@harness/agent-loop/thread-start-group'
import { workspaceWaitIndex } from '@harness/agent-loop/thread-store'
import { Effect } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

export const savedTables = (sql: SqlClient.SqlClient) =>
  sql<{
    readonly name: string
  }>`SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('threads', 'thread_events', 'thread_starts', 'thread_quota_resumes', 'provider_quota', 'background_waits', 'request_waits', 'thread_workspace_state')
    UNION ALL SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN ('thread_events_lifecycle', 'thread_events_input_receipt', ${workspaceWaitIndex})
    UNION ALL SELECT 'threads.read_only' FROM pragma_table_info('threads') WHERE name = 'read_only'
    UNION ALL SELECT 'threads.inherited_through' FROM pragma_table_info('threads') WHERE name = 'inherited_through'
    UNION ALL SELECT 'thread_events.recorded_at' FROM pragma_table_info('thread_events') WHERE name = 'recorded_at'
    UNION ALL SELECT 'threads.thread_group' FROM pragma_table_info('threads') WHERE name = 'thread_group'
    UNION ALL SELECT 'threads.lifecycle' FROM pragma_table_info('threads') WHERE name = 'lifecycle'
    UNION ALL SELECT 'threads.position' FROM pragma_table_info('threads') WHERE name = 'position'`.pipe(
    Effect.map((rows) => {
      const names = new Set(rows.map(({ name }) => name))

      return {
        threads: names.has('threads'),
        resumes: names.has('thread_quota_resumes'),
        waits: names.has('background_waits') && names.has('request_waits'),
        derivedTitles: names.has('thread_workspace_state'),
        quotas: names.has('provider_quota'),
        starts: names.has('thread_starts'),
        events: names.has('thread_events'),
        lifecycleIndex: names.has('thread_events_lifecycle'),
        receiptIndex: names.has('thread_events_input_receipt'),
        waitIndex: names.has(workspaceWaitIndex),
        readOnly: names.has('threads.read_only'),
        sideChats: names.has('threads.inherited_through'),
        recordedAt: names.has('thread_events.recorded_at'),
        groups: names.has('threads.thread_group'),
        lifecycle: names.has('threads.lifecycle'),
        position: names.has('threads.position'),
      }
    }),
  )

export const savedColumns = (
  sql: SqlClient.SqlClient,
  tables: Effect.Success<ReturnType<typeof savedTables>>,
) => {
  const project = sql`COALESCE(t.project, t.cwd)`
  const unset = sql`NULL`

  const saved = (present: boolean, column: string) => (present ? sql.unsafe(column) : unset)

  const projectFields = (path: Statement.Fragment) => ({
    projectName: sql`(SELECT p.name FROM projects p WHERE p.path = ${path})`,
    listed: sql`NOT EXISTS (SELECT 1 FROM projects p WHERE p.path = ${path} AND p.removed_at IS NOT NULL)`,
  })

  return {
    project,
    ...projectFields(project),
    start: {
      ...projectFields(sql`json_extract(s.request, '$.project')`),
      threadGroup: saved(tables.threads && tables.groups, threadStartGroupSql),
    },
    resume: tables.resumes
      ? sql`(SELECT job FROM thread_quota_resumes WHERE thread_id = t.id)`
      : unset,
    waits: saved(
      tables.waits,
      heldWaitsSql('t.id', tables.derivedTitles ? derivedNamesSql : savedNamesSql),
    ),
    readOnly: saved(tables.readOnly, 't.read_only'),
    sideAccess: saved(tables.sideChats, 't.side_access'),
    sideFinishedAt: saved(tables.sideChats, 't.side_finished_at'),
    inheritedFrom: saved(tables.sideChats, 't.inherited_from'),
    inheritedThrough: saved(tables.sideChats, 't.inherited_through'),
    recordedAt: saved(tables.recordedAt, 'recorded_at'),
    threadGroup: saved(tables.groups, 't.thread_group'),
    lifecycle: saved(tables.lifecycle, 't.lifecycle'),
    position: saved(tables.position, 't.position'),
  }
}
