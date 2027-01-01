import { followRequest, lostWait } from '@harness/agent-loop/thread-requests'
import type { HeldRequest } from '@harness/agent-loop/thread-requests'
import {
  deliverySettlement,
  lifecycleEvent,
  readHistoryRows,
  receiptEvent,
} from '@harness/agent-loop/thread-store'
import type { SavedRow } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

type Directed = {
  readonly participant: ThreadId
  readonly inputId: InputId
  readonly sequence: number
}

type BatchRow = SavedRow & { readonly position: number }

const admissions = (sql: SqlClient.SqlClient, inputs: ReadonlyArray<Directed>) => {
  const keys = inputs.map(({ participant, inputId, sequence }) => ({
    participant,
    inputId,
    sequence,
  }))

  return sql`
    WITH requests AS (
      SELECT key AS position, value ->> 'participant' AS participant,
        value ->> 'inputId' AS input, value ->> 'sequence' AS queued
      FROM json_each(${JSON.stringify(keys)})
    ), admitted AS MATERIALIZED (
      SELECT *, (
        SELECT sequence FROM thread_events INDEXED BY thread_events_lifecycle
        WHERE thread_id = participant AND sequence > queued AND ${lifecycleEvent(sql)}
          AND json_extract(payload, '$._tag') = 'InputAccepted'
          AND json_extract(payload, '$.inputId') = input
        ORDER BY sequence LIMIT 1
      ) AS accepted FROM requests
    ), bindings AS MATERIALIZED (
      SELECT position, participant, COALESCE((
        SELECT sequence FROM thread_events INDEXED BY thread_events_delivery_settled_case
        WHERE thread_id = participant AND sequence > queued AND sequence < COALESCE(accepted, ${Number.MAX_SAFE_INTEGER})
          AND ${deliverySettlement(sql)} AND json_extract(payload, '$._tag') = 'InputWithdrawn'
          AND json_extract(payload, '$.inputId') = input
        ORDER BY sequence LIMIT 1
      ), accepted) AS bound FROM admitted
    )
  `
}

const runWindows = (sql: SqlClient.SqlClient) => sql`
  runs AS MATERIALIZED (
    SELECT position, participant, bound, json_extract(payload, '$.runId') AS run
    FROM bindings CROSS JOIN thread_events WHERE thread_id = participant AND sequence = bound
  ), windows AS MATERIALIZED (
    SELECT *, (
      SELECT sequence FROM thread_events INDEXED BY thread_events_accepted_run
      WHERE thread_id = participant AND json_extract(payload, '$.runId') = run
        AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'InputAccepted' END
      ORDER BY sequence LIMIT 1
    ) AS first, (
      SELECT sequence FROM thread_events INDEXED BY thread_events_lifecycle
      WHERE thread_id = participant AND sequence > bound AND ${lifecycleEvent(sql)}
        AND json_extract(payload, '$.runId') = run AND json_extract(payload, '$._tag') IN
          ('RunEnded', 'RunCancelled', 'RunPaused', 'InputAccepted', 'QuestionAnswered')
      ORDER BY sequence LIMIT 1
    ) AS stop FROM runs WHERE run IS NOT NULL
  ), responses AS MATERIALIZED (
    SELECT *, CASE WHEN EXISTS (
      SELECT 1 FROM thread_events WHERE thread_id = participant AND sequence = stop
        AND json_extract(payload, '$._tag') = 'RunEnded' AND json_type(payload, '$.failure') IS NULL
    ) THEN (
      SELECT json_extract(payload, '$.responseId') FROM thread_events
      WHERE thread_id = participant AND sequence > bound AND sequence < stop
        AND json_extract(payload, '$.runId') = run AND json_type(payload, '$.responseId') = 'text'
      ORDER BY sequence DESC LIMIT 1
    ) END AS response FROM windows WHERE first = bound
  )
`

const readBatch = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  bindings: Statement.Fragment,
) {
  const rows = yield* sql<BatchRow>`
    ${bindings}, ${runWindows(sql)}
    SELECT position, sequence, payload, recorded_at AS recordedAt, NULL AS output_zstd
    FROM runs CROSS JOIN thread_events WHERE thread_id = participant AND sequence = bound
    UNION ALL
    SELECT position, sequence, payload, recorded_at, NULL
    FROM windows CROSS JOIN thread_events
    WHERE first < bound AND thread_id = participant AND sequence = first
    UNION ALL
    SELECT position, sequence, payload, recorded_at, NULL
    FROM responses CROSS JOIN thread_events
    WHERE thread_id = participant AND sequence > bound AND sequence <= COALESCE(stop, ${Number.MAX_SAFE_INTEGER})
      AND json_extract(payload, '$.runId') = run
      AND (json_extract(payload, '$._tag') IN ('QuestionAsked', 'ProviderAccountChanged')
        OR sequence = stop OR (json_extract(payload, '$.responseId') = response
          AND json_extract(payload, '$._tag') = 'ItemCompleted'
          AND json_extract(payload, '$.item._tag') = 'AssistantText'))
    ORDER BY position, sequence
  `

  const histories = new Map<number, ReadonlyArray<ThreadEvent>>()

  for (const [position, batch] of Map.groupBy(rows, (row) => row.position)) {
    histories.set(position, (yield* readHistoryRows(batch, 0)).events)
  }

  return histories
})

const waitSurvivedAdmission = (
  sql: SqlClient.SqlClient,
  participant: ThreadId,
  after: number,
  waits: HeldRequest['waits'],
) => sql`EXISTS (
  WITH original AS MATERIALIZED (
    SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.runId') AS owner
    FROM thread_events CROSS JOIN json_each(payload, '$.waits')
    WHERE thread_id = ${participant} AND sequence = ${after}
      AND json_extract(value, '$.id') IN ${sql.in(waits)}
  ), boundary AS MATERIALIZED (
    SELECT sequence, payload FROM thread_events INDEXED BY thread_events_lifecycle
    WHERE thread_id = ${participant} AND sequence > interruption.admitted AND ${lifecycleEvent(sql)}
      AND json_extract(payload, '$._tag') = 'RunEnded' AND json_type(payload, '$.failure') IS NULL
    ORDER BY sequence LIMIT 1
  )
  SELECT 1 FROM boundary CROSS JOIN json_each(payload, '$.waits')
    WHERE (json_extract(value, '$.id'), json_extract(value, '$.runId')) IN (SELECT id, owner FROM original)
  UNION ALL
  SELECT 1 FROM thread_events
    WHERE thread_id = ${participant} AND sequence > interruption.admitted
      AND sequence < COALESCE((SELECT sequence FROM boundary), ${Number.MAX_SAFE_INTEGER})
      AND json_extract(payload, '$._tag') = 'CommandSessionClosed'
      AND (json_extract(payload, '$.reason') = 'Lost' OR json_extract(payload, '$.background.status') = 'stopped')
      AND (json_extract(payload, '$.sessionId'), json_extract(payload, '$.runId')) IN (SELECT id, owner FROM original)
)`

const waitStep = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  participant: ThreadId,
  after: number,
  { waits }: HeldRequest,
) {
  const ids = sql.in(waits)

  const active = yield* sql`
    SELECT 1 FROM background_waits WHERE thread_id = ${participant} AND id IN ${ids} LIMIT 1
  `

  const rows = yield* sql<SavedRow>`
    WITH later AS NOT MATERIALIZED (
      SELECT a.sequence AS admitted, q.sequence AS queued,
        json_extract(q.payload, '$.background') AS reports, json_type(q.payload, '$.origin') AS origin
      FROM thread_events a INDEXED BY thread_events_lifecycle
      LEFT JOIN thread_events q INDEXED BY thread_events_input_receipt
        ON q.thread_id = a.thread_id AND q.sequence < a.sequence AND ${receiptEvent(sql, sql`q.payload`)}
        AND json_extract(a.payload, '$._tag') = 'InputAccepted'
        AND json_extract(q.payload, '$.inputId') = json_extract(a.payload, '$.inputId')
        AND json_extract(q.payload, '$._tag') = 'InputQueued'
      WHERE a.thread_id = ${participant} AND a.sequence > ${after} AND ${lifecycleEvent(sql, sql`a.payload`)}
        AND json_extract(a.payload, '$._tag') IN ('InputAccepted', 'QuestionAnswered')
    ), resumed AS MATERIALIZED (
      SELECT admitted, queued FROM later
      WHERE EXISTS (
        SELECT 1 FROM json_each(reports) WHERE json_extract(value, '$.id') IN ${ids}
      )
      ORDER BY admitted LIMIT 1
    ), interruption AS MATERIALIZED (
      SELECT admitted FROM later WHERE origin IS NULL AND reports IS NULL
        AND admitted < COALESCE((SELECT admitted FROM resumed), ${Number.MAX_SAFE_INTEGER})
      ORDER BY admitted LIMIT 1
    ), next AS MATERIALIZED (
      SELECT admitted, queued FROM resumed
      UNION ALL
      SELECT admitted, NULL FROM interruption WHERE ${active.length} OR EXISTS (SELECT 1 FROM resumed)
        OR ${waitSurvivedAdmission(sql, participant, after, waits)}
      ORDER BY admitted LIMIT 1
    )
    SELECT sequence, payload, recorded_at AS recordedAt, NULL AS output_zstd
    FROM thread_events WHERE thread_id = ${participant}
      AND sequence IN (SELECT admitted FROM next UNION ALL SELECT queued FROM next)
    ORDER BY sequence
  `

  return { live: active.length > 0, next: (yield* readHistoryRows(rows, 0)).events }
})

const observe = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: Directed,
  events: ReadonlyArray<ThreadEvent>,
) {
  const { inputId, participant } = input
  const history = [...events]
  let state = followRequest(inputId, history, 'Exclusive')
  let after = history.at(-1)?.sequence ?? input.sequence

  while (state._tag === 'Held') {
    const { live, next } = yield* waitStep(sql, participant, after, state)
    const admission = next.at(-1)

    if (!admission) {
      return live ? state : lostWait(inputId, state)
    }

    after = admission.sequence

    state = followRequest(inputId, [...history, ...next], 'Exclusive')

    if (state._tag === 'Running') {
      const binding = sql`WITH bindings AS (
        SELECT 0 AS position, ${participant} AS participant, ${admission.sequence} AS bound
      )`

      const batch = yield* readBatch(sql, binding)

      history.push(...next.slice(0, -1), ...(batch.get(0) ?? []))

      state = followRequest(inputId, history, 'Exclusive')

      after = history.at(-1)?.sequence ?? after
    }
  }

  return state
})

export const participantStates = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  inputs: ReadonlyArray<Directed>,
) {
  const histories = yield* readBatch(sql, admissions(sql, inputs))

  return yield* Effect.forEach(inputs, (input, index) =>
    observe(sql, input, histories.get(index) ?? []),
  )
})
