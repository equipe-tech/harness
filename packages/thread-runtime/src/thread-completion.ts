import { holdsThread } from '@harness/agent-loop/background-waits'
import { consumedThreadWaits } from '@harness/agent-loop/thread-requests'
import {
  deliverySettlement,
  lifecycleEvent,
  readSavedHistory,
} from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import { storedThreadSettings } from './thread-settings.ts'

const openRun = () => new WorkspaceError({ reason: 'OpenRun' })

export const checkSnooze = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, id: ThreadId) {
  const { runId } = yield* storedThreadSettings(sql).readRun(id)

  if (runId === undefined) {
    return
  }

  const [question] = yield* sql`
    SELECT json_extract(payload, '$._tag') AS tag FROM thread_events
    WHERE thread_id = ${id} AND ${lifecycleEvent(sql)}
      AND json_extract(payload, '$.runId') = ${runId}
      AND json_extract(payload, '$._tag') IN ('QuestionAsked', 'QuestionAnswered')
    ORDER BY sequence DESC LIMIT 1
  `

  if (question?.tag === 'QuestionAsked') {
    return yield* openRun()
  }
})

const unfinishedWork = (sql: SqlClient.SqlClient, id: ThreadId, settled: Statement.Fragment) => sql`
  WITH members AS MATERIALIZED (SELECT id FROM threads WHERE id = ${id} OR coordinator = ${id}),
  inputs AS (
    SELECT thread_id, json_extract(payload, '$.inputId') AS input, sequence, 1 AS queued
    FROM thread_events INDEXED BY thread_events_input_receipt
    WHERE thread_id IN (SELECT id FROM members)
      AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') IN ('InputQueued', 'QuestionAnswered') END
      AND json_extract(payload, '$._tag') = 'InputQueued'
    UNION ALL
    SELECT thread_id, json_extract(payload, '$.inputId'), sequence, 0
    FROM thread_events INDEXED BY thread_events_lifecycle
    WHERE thread_id IN (SELECT id FROM members) AND ${lifecycleEvent(sql)}
      AND json_extract(payload, '$._tag') = 'InputAccepted'
    UNION ALL
    SELECT thread_id, json_extract(payload, '$.inputId'), sequence, 0
    FROM ${settled} WHERE thread_id IN (SELECT id FROM members)
      AND json_extract(payload, '$._tag') = 'InputWithdrawn'
  )
  SELECT 1 FROM threads t WHERE coordinator = ${id} AND (
    SELECT json_extract(payload, '$._tag') FROM thread_events INDEXED BY thread_events_lifecycle
    WHERE thread_id = t.id AND ${lifecycleEvent(sql)}
    ORDER BY sequence DESC LIMIT 1
  ) NOT IN ('RunEnded', 'RunCancelled')
  UNION ALL
  SELECT 1 FROM inputs GROUP BY thread_id, input
  HAVING MAX(sequence) = MAX(CASE WHEN queued THEN sequence END)
  UNION ALL
  SELECT 1 FROM thread_events INDEXED BY thread_events_lifecycle WHERE thread_id = ${id} AND ${lifecycleEvent(sql)}
    AND json_extract(payload, '$._tag') IN ('TaskDelegated', 'TaskFinished')
  GROUP BY json_extract(payload, '$.runId'), json_extract(payload, '$.toolCallId')
  HAVING MAX(sequence) = MAX(CASE WHEN json_extract(payload, '$._tag') = 'TaskDelegated' THEN sequence END)
  LIMIT 1
`

const pendingDelivery = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  settled: Statement.Fragment,
) {
  const pending = yield* sql<{ readonly request: string; readonly status: string | null }>`
    WITH intents AS MATERIALIZED (
      SELECT thread_id, json_extract(payload, '$.request') AS request, json_extract(payload, '$.notify') AS notify
      FROM thread_events INDEXED BY thread_events_requests
      WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ThreadRequested' END
        AND (thread_id = ${id} OR json_extract(payload, '$.target') = ${id})
    ), outcomes AS MATERIALIZED (
      SELECT thread_id, json_extract(payload, '$.request') AS request, json_extract(payload, '$.status') AS status
      FROM ${settled} WHERE thread_id IN (SELECT thread_id FROM intents)
        AND json_extract(payload, '$._tag') = 'ThreadRequestClosed'
    )
    SELECT request, status FROM intents LEFT JOIN outcomes USING(thread_id, request)
    WHERE status IS NULL OR (
      intents.thread_id = ${id} AND notify = 1 AND status <> 'unavailable'
      AND request NOT IN (
        SELECT json_extract(payload, '$.request') FROM ${settled}
        WHERE thread_id = ${id} AND json_extract(payload, '$._tag') = 'ThreadNotificationSkipped'
      )
      AND 'outcome:' || request NOT IN (
        SELECT json_extract(payload, '$.inputId') FROM thread_events INDEXED BY thread_events_lifecycle
        WHERE thread_id = ${id} AND ${lifecycleEvent(sql)}
          AND json_extract(payload, '$._tag') IN ('InputAccepted', 'QuestionAnswered')
      )
    )
  `

  if (!pending.length) {
    return false
  }

  if (pending.some(({ status }) => status === null)) {
    return true
  }

  const consumed = new Set(consumedThreadWaits(yield* readSavedHistory(sql)(id)))

  return pending.some(({ request }) => !consumed.has(request))
})

export const checkCompletion = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  readSequence: number,
  protectResults: boolean,
) {
  const run = yield* storedThreadSettings(sql).readRun(id)

  if (run.runId !== undefined) {
    return yield* openRun()
  }

  if (protectResults && (run.failure || (run.completedSequence ?? 0) > readSequence)) {
    return yield* new WorkspaceError({ reason: 'Busy' })
  }

  if (protectResults && (yield* sql`SELECT 1 WHERE ${holdsThread(sql, sql`${id}`)}`).length) {
    return yield* openRun()
  }

  const settled = sql`(
    SELECT thread_id, sequence, payload
    FROM thread_events INDEXED BY thread_events_delivery_settled_case
    WHERE ${deliverySettlement(sql)}
  )`

  if (
    (yield* unfinishedWork(sql, id, settled)).length ||
    (yield* pendingDelivery(sql, id, settled))
  ) {
    return yield* openRun()
  }
})
