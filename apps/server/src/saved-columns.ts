import { heldWaitsSql, heldRoomWaitSql } from '@harness/agent-loop/background-waits'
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
    UNION ALL SELECT 'background_waits.watch' FROM pragma_table_info('background_waits') WHERE name = 'watch'
    UNION ALL SELECT 'threads.' || name FROM pragma_table_info('threads')
    UNION ALL SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'run_orders'
      AND (SELECT COUNT(*) FROM pragma_table_info('run_orders') WHERE name IN ('thread_id', 'run_id', 'text')) = 3
    UNION ALL SELECT 'thread_events.recorded_at' FROM pragma_table_info('thread_events') WHERE name = 'recorded_at'`.pipe(
    Effect.map((rows) => {
      const names = new Set(rows.map(({ name }) => name))
      const waits = names.has('background_waits') && names.has('request_waits')

      return {
        threads: names.has('threads'),
        resumes: names.has('thread_quota_resumes'),
        waits,
        roomWatches: waits && names.has('background_waits.watch'),
        derivedTitles: names.has('thread_workspace_state'),
        quotas: names.has('provider_quota'),
        starts: names.has('thread_starts'),
        events: names.has('thread_events'),
        lifecycleIndex: names.has('thread_events_lifecycle'),
        receiptIndex: names.has('thread_events_input_receipt'),
        waitIndex: names.has(workspaceWaitIndex),
        captain: names.has('threads.captain'),
        runOrders: names.has('run_orders'),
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
    resume: saved(tables.resumes, '(SELECT job FROM thread_quota_resumes WHERE thread_id = t.id)'),
    waits: saved(
      tables.waits,
      heldWaitsSql('t.id', tables.derivedTitles ? derivedNamesSql : savedNamesSql),
    ),
    heldRoomWait: saved(tables.roomWatches, heldRoomWaitSql('t.id')),
    readOnly: saved(tables.readOnly, 't.read_only'),
    captain: saved(tables.captain, 't.captain'),
    parentCaptain: saved(
      tables.captain && tables.sideChats,
      'CASE WHEN t.side_access IS NOT NULL THEN (SELECT p.captain FROM threads p WHERE p.id = t.coordinator) END',
    ),
    runOrders: saved(
      tables.runOrders,
      "(SELECT json_object('runId', o.run_id, 'text', o.text) FROM run_orders o WHERE o.thread_id = t.id)",
    ),
    sideAccess:
      tables.captain && tables.sideChats
        ? sql`CASE WHEN t.side_access IS NOT NULL AND EXISTS (
          SELECT 1 FROM threads p WHERE p.id = t.coordinator AND p.captain IS NOT NULL
        ) THEN 'ReadOnly' ELSE t.side_access END`
        : saved(tables.sideChats, 't.side_access'),
    sideFinishedAt: saved(tables.sideChats, 't.side_finished_at'),
    inheritedFrom: saved(tables.sideChats, 't.inherited_from'),
    inheritedThrough: saved(tables.sideChats, 't.inherited_through'),
    recordedAt: saved(tables.recordedAt, 'recorded_at'),
    threadGroup: saved(tables.groups, 't.thread_group'),
    lifecycle: saved(tables.lifecycle, 't.lifecycle'),
    position: saved(tables.position, 't.position'),
  }
}
