import type { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { notificationIdSql } from './request-waits.ts'
import {
  savedAccepted,
  savedLifecycle,
  savedReceipt,
  settledDelivery,
} from './thread-event-filters.ts'
import { ThreadStoreError } from './thread-store-error.ts'

const lastLifecycle = (threadId: string, before = '') => `(
  SELECT sequence FROM thread_events INDEXED BY thread_events_lifecycle
  WHERE thread_id = ${threadId} AND ${savedLifecycle} ${before}
  ORDER BY sequence DESC LIMIT 1
)`

const succeeded = (threadId: string, sequence: string) => `COALESCE((
  SELECT CASE WHEN json_valid(payload) THEN
    json_extract(payload, '$._tag') = 'RunEnded' AND json_type(payload, '$.failure') IS NULL
  END FROM thread_events WHERE thread_id = ${threadId} AND sequence = ${sequence}
), 0)`

const stoppedWithoutUser = `CASE WHEN json_valid(stop.payload) THEN
  CASE json_extract(stop.payload, '$._tag')
    WHEN 'RunEnded' THEN json_type(stop.payload, '$.failure') IS NOT NULL
    WHEN 'RunCancelled' THEN json_type(stop.payload, '$.source') IS NOT NULL
      OR json_type(stop.payload, '$.cause') IS NOT NULL
  END
END`

const firstAccepted = (threadId: string) => `(
  SELECT sequence FROM thread_events INDEXED BY thread_events_accepted_run
  WHERE thread_id = ${threadId} AND ${savedAccepted}
    AND json_extract(payload, '$.runId') = json_extract(stop.payload, '$.runId')
  ORDER BY sequence LIMIT 1
)`

const startedByRequest = (threadId: string) => `EXISTS (
  SELECT 1 FROM thread_events INDEXED BY thread_events_input_receipt
  WHERE thread_id = ${threadId} AND ${savedReceipt}
    AND json_extract(payload, '$.inputId') = json_extract(opening.payload, '$.inputId')
    AND (json_extract(payload, '$.origin.kind') = 'Request' OR (
      json_extract(payload, '$.continuation') AND json_type(payload, '$.mayCoordinate') IS NULL
    ))
)`

const lastEnd = (threadId: string) => `
  SELECT sequence AS ended_at, json_extract(payload, '$.failure.reason') AS reason
  FROM thread_events INDEXED BY thread_events_lifecycle
  WHERE thread_id = ${threadId} AND ${savedLifecycle}
    AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') IN ('RunEnded', 'RunCancelled') END
  ORDER BY sequence DESC LIMIT 1
`

const holdsQueue = (reason: string) => `${reason} IN ('AccountChanged', 'BillingRestricted')`

const unacceptedInput = (threadId: string, source: string, condition: string) => `
  SELECT input, MAX(queued_at) AS queued_at, MAX(own) AS own FROM (
    SELECT json_extract(payload, '$.inputId') AS input, sequence AS queued_at,
      json_type(payload, '$.origin') IS NULL AS own
    FROM ${source} CROSS JOIN thread_events INDEXED BY thread_events_input_receipt
    WHERE thread_id = ${threadId} AND ${savedReceipt}
      AND json_extract(payload, '$._tag') = 'InputQueued' AND ${condition}
    UNION ALL
    SELECT json_extract(payload, '$.inputId'), NULL, NULL
    FROM ${source} CROSS JOIN thread_events INDEXED BY thread_events_accepted_run
    WHERE thread_id = ${threadId} AND ${savedAccepted}
  ) GROUP BY input HAVING COUNT(*) = COUNT(queued_at)
`

const heldInput = `sequence < ended_at AND (reason = 'AccountChanged' OR (
  json_type(payload, '$.origin') IS NULL AND json_type(payload, '$.background') IS NULL
))`

const notWithdrawn = (threadId: string) => `NOT EXISTS (
  SELECT 1 FROM thread_events
  WHERE thread_id = ${threadId} AND sequence > queued_at AND ${settledDelivery}
    AND json_extract(payload, '$._tag') = 'InputWithdrawn'
    AND json_extract(payload, '$.inputId') = input
)`

const strandedInput = (threadId: string) => `
  SELECT MAX(own) FROM unaccepted WHERE ${notWithdrawn(threadId)}
`

export const startsQueuedInput = (threadId: string) => `EXISTS (
  WITH last_stop AS (
    SELECT sequence AS stopped_at, json_extract(payload, '$._tag') = 'RunEnded'
      AND NOT ${holdsQueue("COALESCE(json_extract(payload, '$.failure.reason'), '')")} AS starts_next
    FROM thread_events WHERE thread_id = ${threadId} AND sequence = ${lastLifecycle(threadId)}
  )
  SELECT 1 FROM (${unacceptedInput(threadId, 'last_stop', '(starts_next OR sequence > stopped_at)')})
  WHERE ${notWithdrawn(threadId)}
)`

const waitsForNewInput = (threadId: string) => `EXISTS (
  SELECT 1 FROM last_end WHERE reason = 'AccountChanged' AND NOT EXISTS (
    SELECT 1 FROM thread_events INDEXED BY thread_events_input_receipt
    WHERE thread_id = ${threadId} AND ${savedReceipt} AND sequence > ended_at
      AND json_extract(payload, '$._tag') = 'InputQueued'
  ) AND NOT EXISTS (
    SELECT 1 FROM request_waits WHERE request_waits.thread_id = ${threadId} AND NOT EXISTS (
      SELECT 1 FROM thread_events INDEXED BY thread_events_input_receipt
      WHERE thread_id = ${threadId} AND ${savedReceipt}
        AND json_extract(payload, '$.inputId') = ${notificationIdSql('request_waits.request')}
    )
  )
)`

export const wakeDecision = (threadId: string) => `
  WITH RECURSIVE deciding(sequence) AS (
    SELECT ${lastLifecycle(threadId)}
    UNION ALL
    SELECT ${lastLifecycle(threadId, 'AND sequence < opening.sequence')}
    FROM deciding CROSS JOIN thread_events stop CROSS JOIN thread_events opening
    WHERE stop.thread_id = ${threadId} AND stop.sequence = deciding.sequence
      AND ${stoppedWithoutUser}
      AND opening.thread_id = ${threadId} AND opening.sequence = ${firstAccepted(threadId)}
      AND opening.sequence < stop.sequence
      AND ${startedByRequest(threadId)}
  ), verdict AS (
    SELECT COUNT(*) > COUNT(sequence) AS none_left, MIN(sequence) AS sequence FROM deciding
  ), decided AS (
    SELECT none_left OR ${succeeded(threadId, 'verdict.sequence')} AS succeeded FROM verdict
  ), last_end AS (${lastEnd(threadId)}), blocked AS (
    SELECT ended_at, reason FROM last_end WHERE ${holdsQueue('reason')}
  ), unaccepted AS (${unacceptedInput(threadId, 'blocked', heldInput)}), judged AS MATERIALIZED (
    SELECT succeeded, CASE WHEN succeeded THEN (${strandedInput(threadId)}) END AS stranded FROM decided
  ), decision AS MATERIALIZED (
    SELECT succeeded, succeeded AND stranded IS NULL AS waits,
      succeeded AND stranded IS NOT 1 AND NOT ${waitsForNewInput(threadId)} AS outcomes
    FROM judged
  )
  SELECT succeeded, outcomes, waits FROM decision
`

const readDecision =
  (column: 'succeeded' | 'outcomes') => (sql: SqlClient.SqlClient, id: ThreadId) =>
    sql
      .unsafe<{ readonly answer: number }>(
        `SELECT ${column} AS answer FROM (${wakeDecision('?1')})`,
        [id],
      )
      .pipe(
        Effect.map(([row]) => row?.answer === 1),
        Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause })),
      )

export const wakesOnOutcome = readDecision('outcomes')

export const decidingRunSucceeded = readDecision('succeeded')
