import { holdsThread } from '@harness/agent-loop/background-waits'
import { wakesOnOutcome } from '@harness/agent-loop/outcome-wakes'
import { owesOutcome, tracksRequestWaits } from '@harness/agent-loop/request-waits'
import { activeEvents } from '@harness/agent-loop/thread-rewinds'
import { lifecycleEvent, requestedEvent, settlementEvents } from '@harness/agent-loop/thread-store'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import { workerRow } from './thread-relation.ts'
import { storedThreadSettings } from './thread-settings.ts'

const openRun = () => new WorkspaceError({ reason: 'OpenRun' })

export const waitsForAnswer = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  runId: RunId,
) {
  const [question] = yield* sql`
    SELECT json_extract(payload, '$._tag') AS tag FROM thread_events
    WHERE thread_id = ${id} AND ${lifecycleEvent(sql)}
      AND json_extract(payload, '$.runId') = ${runId}
      AND json_extract(payload, '$._tag') IN ('QuestionAsked', 'QuestionAnswered')
    ORDER BY sequence DESC LIMIT 1
  `

  return question?.tag === 'QuestionAsked'
})

export const checkSnooze = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, id: ThreadId) {
  const { runId } = yield* storedThreadSettings(sql).readRun(id)

  if (runId !== undefined && (yield* waitsForAnswer(sql, id, runId))) {
    return yield* openRun()
  }
})

const unfinishedWork = (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  settled: Statement.Fragment,
  wakes: boolean,
) => sql`
  WITH members AS MATERIALIZED (
    SELECT id FROM threads t WHERE id = ${id} OR (coordinator = ${id} AND ${workerRow(sql)})
  ),
  inputs AS (
    SELECT thread_id, json_extract(payload, '$.inputId') AS input, sequence, 1 AS queued
    FROM thread_events INDEXED BY thread_events_input_receipt
    WHERE thread_id IN (SELECT id FROM members)
      AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') IN ('InputQueued', 'QuestionAnswered') END
      AND json_extract(payload, '$._tag') = 'InputQueued'
      AND (${wakes ? 1 : 0} OR json_extract(payload, '$.origin.kind') IS NOT 'Outcome')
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
  SELECT 1 FROM threads t WHERE coordinator = ${id} AND ${workerRow(sql)} AND (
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

const openRequests = (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  settled: Statement.Fragment,
  active: Statement.Fragment,
) => sql`
  WITH intents AS MATERIALIZED (
    SELECT thread_id, json_extract(payload, '$.request') AS request
    FROM thread_events INDEXED BY thread_events_requests
    WHERE ${requestedEvent(sql)}
      AND (thread_id = ${id} OR json_extract(payload, '$.target') = ${id})
      AND ${active}
  )
  SELECT 1 FROM intents WHERE (thread_id, request) NOT IN (
    SELECT thread_id, json_extract(payload, '$.request') FROM ${settled}
    WHERE thread_id IN (SELECT thread_id FROM intents)
      AND json_extract(payload, '$._tag') = 'ThreadRequestClosed'
  )
  LIMIT 1
`

const pendingRequests = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  settled: Statement.Fragment,
  wakes: boolean,
) {
  return (
    (wakes && (yield* owesOutcome(sql, id, settled))) ||
    (yield* openRequests(sql, id, settled, yield* activeEvents(sql))).length > 0
  )
})

const owedOutcomesWake = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, id: ThreadId) {
  return !(yield* tracksRequestWaits(sql)) || (yield* wakesOnOutcome(sql, id))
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
    SELECT thread_id, sequence, payload FROM ${yield* settlementEvents(sql)}
  )`

  const wakes = yield* owedOutcomesWake(sql, id)

  if (
    (yield* unfinishedWork(sql, id, settled, wakes)).length ||
    (yield* pendingRequests(sql, id, settled, wakes))
  ) {
    return yield* openRun()
  }
})
