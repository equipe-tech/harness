import type { ThreadId } from '@harness/contracts/ids'
import { DecisionNotice } from '@harness/contracts/project-decisions'
import type { ProjectDecisions } from '@harness/contracts/project-decisions'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

export const eligibleOrigin = (sql: SqlClient.SqlClient) => sql`
  NOT EXISTS (SELECT 1 FROM workspace_settings WHERE name='coordination' AND value='false')
  AND EXISTS (
    SELECT 1 FROM threads t
    JOIN thread_events e ON e.thread_id=t.id AND e.sequence=d.sequence
    LEFT JOIN thread_history_revisions r ON r.thread_id=t.id
    WHERE t.id=d.thread_id AND t.coordinator IS NULL AND t.archived_at IS NULL AND t.read_only=0
      AND COALESCE(t.project,t.cwd)=d.project AND COALESCE(r.revision,0)=d.revision
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id=t.id)
  )`

const originNotices = (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  project: Statement.Fragment,
) => sql`
  WITH RECURSIVE replacement_chain(project, origin_number, number, retired) AS (
    SELECT d.project, d.number, d.number, d.retired
    FROM project_decisions d
    WHERE d.project=${project} AND d.thread_id=${thread} AND d.retired=1 AND d.notify_origin=1
      AND ${eligibleOrigin(sql)}
    UNION ALL
    SELECT next.project, chain.origin_number, next.number, next.retired
    FROM replacement_chain chain
    JOIN project_decisions next ON next.project=chain.project AND next.replaces=chain.number
      AND next.number>chain.number
    WHERE chain.retired=1
  )
  SELECT origin_number AS number, MAX(CASE WHEN retired=0 THEN number END) AS replacement
  FROM replacement_chain GROUP BY origin_number ORDER BY origin_number DESC`

export const decodeNotices = Schema.decodeUnknownEffect(Schema.Array(DecisionNotice))

export const memoryNotices = (sql: SqlClient.SqlClient, caller: ThreadId) => sql`
  UNION ALL
  SELECT owner.*,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,n.number,n.replacement
  FROM owner JOIN workspace_settings s ON s.name='decision_observer' AND json_extract(s.value,'$.observer.enabled')=1
  JOIN (${originNotices(sql, caller, sql`(SELECT project FROM owner)`)}) n
  WHERE owner.enabled=1`

export const decisionNotices = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { decisions, thread, project }: Pick<ProjectDecisions, 'decisions' | 'thread' | 'project'>,
) {
  if (!decisions.some((item) => item.retired && item.source?.thread === thread)) {
    return {}
  }

  const notices = yield* decodeNotices(yield* sql`${originNotices(sql, thread, sql`${project}`)}`)

  return notices.length ? { notices } : {}
})

export const acknowledgeDecision = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { project, thread, notices }: ProjectDecisions,
  number: number,
) {
  if (!notices?.some((item) => item.number === number)) {
    return yield* new WorkspaceError({ reason: 'Busy' })
  }

  yield* sql`UPDATE project_decisions SET notify_origin=0
    WHERE project=${project} AND number=${number} AND thread_id=${thread} AND retired=1`
})
