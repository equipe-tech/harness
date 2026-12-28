import type { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { hasRequestWait, notificationIdSql } from './request-waits.ts'
import { savedAccepted, savedLifecycle, savedReceipt } from './thread-event-filters.ts'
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

export const latestRunSucceeded = (threadId: string) => succeeded(threadId, lastLifecycle(threadId))

const waitsForNewInput = (threadId: string) => `EXISTS (
  SELECT 1 FROM (
    SELECT sequence, payload FROM thread_events INDEXED BY thread_events_lifecycle
    WHERE thread_id = ${threadId} AND ${savedLifecycle}
      AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') IN ('RunEnded', 'RunCancelled') END
    ORDER BY sequence DESC LIMIT 1
  ) change
  WHERE json_extract(change.payload, '$.failure.reason') = 'AccountChanged'
    AND NOT EXISTS (
      SELECT 1 FROM thread_events INDEXED BY thread_events_input_receipt
      WHERE thread_id = ${threadId} AND ${savedReceipt} AND sequence > change.sequence
        AND json_extract(payload, '$._tag') = 'InputQueued'
    )
    AND NOT EXISTS (
      SELECT 1 FROM request_waits WHERE request_waits.thread_id = ${threadId} AND NOT EXISTS (
        SELECT 1 FROM thread_events INDEXED BY thread_events_input_receipt
        WHERE thread_id = ${threadId} AND ${savedReceipt}
          AND json_extract(payload, '$.inputId') = ${notificationIdSql('request_waits.request')}
      )
    )
)`

const outcomeWakes = (threadId: string) => `(
  WITH RECURSIVE deciding(sequence) AS (
    SELECT ${lastLifecycle(threadId)}
    UNION ALL
    SELECT ${lastLifecycle(threadId, 'AND sequence < opening.sequence')}
    FROM deciding CROSS JOIN thread_events stop CROSS JOIN thread_events opening
    WHERE stop.thread_id = ${threadId} AND stop.sequence = deciding.sequence
      AND ${stoppedWithoutUser}
      AND opening.thread_id = ${threadId} AND opening.sequence = ${firstAccepted(threadId)}
      AND ${startedByRequest(threadId)}
  )
  SELECT (none_left OR ${succeeded(threadId, 'verdict.sequence')}) AND NOT ${waitsForNewInput(threadId)}
  FROM (SELECT COUNT(*) > COUNT(sequence) AS none_left, MIN(sequence) AS sequence FROM deciding) verdict
)`

export const awaitedOutcomeWakes = (threadId: string) =>
  `CASE WHEN ${hasRequestWait(threadId)} THEN ${outcomeWakes(threadId)} ELSE 0 END`

export const wakesOnOutcome = (sql: SqlClient.SqlClient, id: ThreadId) =>
  sql.unsafe<{ readonly wakes: number }>(`SELECT ${outcomeWakes('?1')} AS wakes`, [id]).pipe(
    Effect.map(([row]) => row?.wakes === 1),
    Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause })),
  )
