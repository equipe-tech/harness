import { awaitedRequests, notificationId } from '@harness/agent-loop/request-waits'
import { pendingThreadWaits } from '@harness/agent-loop/thread-coordination'
import { ThreadReadPolicy } from '@harness/agent-loop/thread-database'
import { isInvitation } from '@harness/agent-loop/thread-requests'
import type { RequestOutcome, ThreadRequest } from '@harness/agent-loop/thread-requests'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import {
  deliverySettlement,
  lifecycleEvent,
  readHistoryRows,
  receiptEvent,
  requestedEvent,
} from '@harness/agent-loop/thread-store'
import type { SavedRow } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

const requestIndex = (events: ReadonlyArray<ThreadEvent>) => {
  const intents = new Map<InputId, ThreadRequest>()
  const outcomes = new Map<InputId, RequestOutcome>()
  const queued = new Set<InputId>()

  for (const event of events) {
    if (event._tag === 'ThreadRequested') {
      intents.getOrInsert(event.request, event)
    } else if (event._tag === 'ThreadRequestClosed') {
      outcomes.getOrInsert(event.request, event)
    } else if (event._tag === 'InputQueued') {
      queued.add(event.inputId)
    } else if (event._tag === 'InputAccepted' || event._tag === 'InputWithdrawn') {
      queued.delete(event.inputId)
    }
  }

  return { intents, outcomes, queued }
}

export const unsettledRequests = (
  events: ReadonlyArray<ThreadEvent>,
  awaited: ReadonlySet<InputId>,
) => {
  const { intents, outcomes, queued } = requestIndex(events)
  const parked = new Set<string>(pendingThreadWaits(events).map((wait) => wait.request))

  return Array.from(intents.values(), (intent) => ({
    intent,
    outcome: outcomes.get(intent.request),
  })).filter(
    ({ intent, outcome }) =>
      !outcome ||
      (!isInvitation(intent) &&
        (awaited.has(intent.request) ||
          parked.has(intent.request) ||
          queued.has(notificationId(intent.request)))),
  )
}

const anyNotification = notificationId(InputId.make('*'))

const requestEvents = (sql: SqlClient.SqlClient, source: ThreadId) => {
  const saved = sql`sequence, payload, output_zstd, recorded_at AS recordedAt`

  return sql<SavedRow>`
    SELECT ${saved} FROM thread_events INDEXED BY thread_events_requests
    WHERE thread_id = ${source} AND ${requestedEvent(sql)}
    UNION ALL
    SELECT ${saved} FROM thread_events INDEXED BY thread_events_delivery_settled_case
    WHERE thread_id = ${source} AND ${deliverySettlement(sql)}
    UNION ALL
    SELECT sequence, payload, NULL, recorded_at FROM thread_events INDEXED BY thread_events_lifecycle
    WHERE thread_id = ${source} AND ${lifecycleEvent(sql)}
    UNION ALL
    SELECT ${saved} FROM thread_events INDEXED BY thread_events_input_receipt
    WHERE thread_id = ${source} AND ${receiptEvent(sql)}
      AND json_extract(payload, '$.inputId') GLOB ${anyNotification}
      AND json_extract(payload, '$._tag') = 'InputQueued'
    ORDER BY sequence
  `.pipe(Effect.flatMap((rows) => readHistoryRows(rows, 0)))
}

export const senderSettled = (sql: SqlClient.SqlClient, source: ThreadId) =>
  Effect.gen(function* () {
    const { events } = yield* requestEvents(sql, source)

    return (
      projectThreadRun(events).runId === undefined &&
      unsettledRequests(events, yield* awaitedRequests(sql, source)).length === 0
    )
  }).pipe(
    Effect.orElseSucceed(() => false),
    Effect.provideService(ThreadReadPolicy, () => 'Wait'),
  )

export const missingCapacity = (sql: SqlClient.SqlClient, source: ThreadId) =>
  sql<{ readonly outstanding: number }>`
    SELECT count(*) AS outstanding FROM (
      SELECT json_extract(payload,'$.request') FROM thread_events INDEXED BY thread_events_requests
      WHERE thread_id=${source} AND ${requestedEvent(sql)}
      EXCEPT
      SELECT json_extract(payload,'$.request') FROM thread_events INDEXED BY thread_events_delivery_settled_case
      WHERE thread_id=${source} AND ${deliverySettlement(sql)} AND json_extract(payload,'$._tag')='ThreadRequestClosed'
    )
  `.pipe(Effect.map((rows) => rows[0]?.outstanding ?? 0))
