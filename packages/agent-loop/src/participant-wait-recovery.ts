import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { lifecycleEvent, participantKey, receiptEvent } from './thread-event-filters.ts'

const savedHolds = (sql: SqlClient.SqlClient) => sql`
  directed AS MATERIALIZED (
    SELECT thread_id, MIN(sequence) AS first FROM thread_events INDEXED BY thread_events_conversation
    WHERE ${participantKey(sql)} IS NOT NULL AND json_extract(payload, '$._tag') = 'InputQueued'
    GROUP BY thread_id
  ), held AS MATERIALIZED (
    SELECT e.thread_id, json_extract(w.value, '$.id') AS id, json_extract(w.value, '$.runId') AS run_id,
      MIN(e.sequence) FILTER (WHERE json_extract(w.value, '$.runId') = json_extract(e.payload, '$.runId')) AS started,
      MAX(e.sequence) AS confirmed
    FROM directed d CROSS JOIN thread_events e INDEXED BY thread_events_lifecycle
    CROSS JOIN json_each(e.payload, '$.waits') w
    WHERE e.thread_id = d.thread_id AND e.sequence > d.first AND ${lifecycleEvent(sql, sql`e.payload`)}
      AND CASE WHEN json_valid(e.payload) THEN json_extract(e.payload, '$._tag') = 'RunEnded'
        AND json_type(e.payload, '$.failure') IS NULL END
    GROUP BY 1, 2, 3 HAVING started IS NOT NULL
  )
`

const savedAdmissions = (sql: SqlClient.SqlClient) => sql`
  changes AS MATERIALIZED (
    SELECT e.thread_id, e.sequence,
      CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') END AS tag,
      CASE WHEN json_valid(payload) THEN json_extract(payload, '$.inputId') END AS input_id,
      CASE WHEN json_valid(payload) THEN json_extract(payload, '$.sessionId') END AS session_id
    FROM (SELECT thread_id, MIN(started) AS first FROM held GROUP BY thread_id) h
    CROSS JOIN thread_events e
    WHERE e.thread_id = h.thread_id AND e.sequence > h.first AND CASE WHEN json_valid(payload) THEN
      json_extract(payload, '$._tag') IN ('InputAccepted', 'InputWithdrawn', 'QuestionAnswered') OR
      (json_extract(payload, '$._tag') = 'CommandSessionClosed'
        AND (json_extract(payload, '$.reason') = 'Lost' OR json_extract(payload, '$.background.status') = 'stopped'))
    ELSE 1 END
  ), admissions AS MATERIALIZED (
    SELECT a.thread_id, a.sequence, tag IS 'InputWithdrawn' AS withdrawn,
      CASE WHEN tag = 'InputAccepted' AND COUNT(q.sequence) = 1 THEN q.sequence END AS queued,
      CASE WHEN COUNT(q.sequence) = 1 THEN json_extract(q.payload, '$.background') END AS reports,
      CASE WHEN COUNT(q.sequence) = 1 THEN json_type(q.payload, '$.origin') END AS origin
    FROM changes a LEFT JOIN thread_events q INDEXED BY thread_events_input_receipt
      ON q.thread_id = a.thread_id AND q.sequence < a.sequence AND ${receiptEvent(sql, sql`q.payload`)}
      AND tag IN ('InputAccepted', 'InputWithdrawn')
      AND json_extract(q.payload, '$.inputId') = a.input_id
      AND json_extract(q.payload, '$._tag') = 'InputQueued'
    WHERE tag IS NOT 'CommandSessionClosed'
    GROUP BY a.thread_id, a.sequence
  )
`

const recovered = (sql: SqlClient.SqlClient) => sql`
  CREATE TEMP TABLE recovered_waits AS
  WITH ${savedHolds(sql)}, ${savedAdmissions(sql)}, boundaries AS (
    SELECT thread_id, id, run_id, started AS sequence, confirmed, NULL AS queued, NULL AS private
    FROM held
    UNION ALL
    SELECT thread_id, session_id, NULL, sequence, NULL, NULL, NULL
    FROM changes WHERE tag = 'CommandSessionClosed'
    UNION ALL
    SELECT thread_id, NULL, NULL, sequence, NULL, NULL, sequence FROM admissions
    WHERE NOT withdrawn AND reports IS NULL AND origin IS NULL
    UNION ALL
    SELECT thread_id, json_extract(value, '$.id'), NULL, sequence, NULL, queued, NULL
    FROM admissions CROSS JOIN json_each(reports)
  ), interruptions AS (
    SELECT *, MIN(private) OVER (PARTITION BY thread_id ORDER BY sequence DESC) AS interruption
    FROM boundaries
  ), following AS (
    SELECT *, LEAD(sequence) OVER later AS next, LEAD(queued) OVER later AS receipt,
      LEAD(run_id) OVER later AS replacement
    FROM interruptions WHERE id IS NOT NULL
    WINDOW later AS (PARTITION BY thread_id, id ORDER BY sequence)
  ), proven AS (
    SELECT f.*, w.id IS NOT NULL AS live,
      CASE WHEN receipt > sequence THEN next END AS resumed,
      CASE WHEN next IS NOT NULL AND replacement IS NULL THEN
        CASE WHEN interruption < next THEN interruption END
        WHEN interruption <= confirmed OR w.id IS NOT NULL THEN interruption
      END AS takeover
    FROM following f LEFT JOIN background_waits w
      ON w.thread_id = f.thread_id AND w.id = f.id AND w.run_id = f.run_id AND w.ready = 1
    WHERE f.run_id IS NOT NULL
  )
  SELECT p.thread_id, p.id, p.run_id, p.sequence, COALESCE(c.admitted, p.takeover, p.resumed) AS admitted,
    CASE WHEN c.admitted IS NOT NULL THEN c.queued
      WHEN p.takeover IS NULL AND p.resumed IS NOT NULL THEN p.receipt END AS queued
  FROM proven p LEFT JOIN background_wait_continuations c USING (thread_id, id, run_id)
  WHERE p.live OR p.resumed IS NOT NULL OR p.takeover IS NOT NULL OR c.admitted IS NOT NULL
`

const registered = (sql: SqlClient.SqlClient) => sql`
  CREATE TEMP TABLE recovered_waits AS
  WITH ${savedHolds(sql)}
  SELECT c.*, h.started AS sequence
  FROM held h JOIN background_wait_continuations c USING (thread_id, id, run_id)
`

export const recoverContinuations = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: 'Registered' | 'History',
) {
  yield* source === 'Registered' ? registered(sql) : recovered(sql)

  yield* sql`DELETE FROM background_wait_continuations`

  yield* sql`
    INSERT INTO background_wait_continuations (thread_id, id, run_id, admitted, queued)
    SELECT thread_id, id, run_id, admitted, queued FROM recovered_waits ORDER BY thread_id, sequence
  `

  yield* sql`DROP TABLE temp.recovered_waits`
})
