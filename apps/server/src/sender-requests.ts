import { pendingThreadWaits } from '@harness/agent-loop/thread-coordination'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { isQueuedInput } from '@harness/agent-loop/thread-projections'
import { consumedThreadWaits } from '@harness/agent-loop/thread-requests'
import type { RequestOutcome, ThreadRequest } from '@harness/agent-loop/thread-requests'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import {
  deliverySettlement,
  lifecycleEvent,
  readHistoryRows,
  receiptEvent,
  threadWaitSequences,
} from '@harness/agent-loop/thread-store'
import type { SavedRow } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import { delivered } from './request-delivery.ts'
import { notificationId, requestedEvent, requestSources } from './request-intent.ts'

const requestIndex = (events: ReadonlyArray<ThreadEvent>) => {
  const intents = new Map<InputId, ThreadRequest>()
  const outcomes = new Map<InputId, RequestOutcome>()
  const notifications = new Map<InputId, Array<ThreadEvent>>()

  for (const event of events) {
    if (event._tag === 'ThreadRequested') {
      intents.getOrInsert(event.request, event)
    } else if (event._tag === 'ThreadRequestClosed') {
      outcomes.getOrInsert(event.request, event)
    } else if (event._tag === 'ThreadNotificationSkipped') {
      notifications.getOrInsert(notificationId(event.request), []).push(event)
    } else if (
      event._tag === 'InputQueued' ||
      event._tag === 'InputAccepted' ||
      event._tag === 'InputWithdrawn' ||
      event._tag === 'QuestionAnswered'
    ) {
      notifications.getOrInsert(event.inputId, []).push(event)
    }
  }

  return { intents, outcomes, notifications }
}

export function* senderRequests(events: ReadonlyArray<ThreadEvent>) {
  const { intents, outcomes, notifications } = requestIndex(events)
  const waits = new Set(pendingThreadWaits(events).map((wait) => wait.request))
  const consumed = new Set(consumedThreadWaits(events))

  for (const [request, intent] of intents) {
    const outcome = outcomes.get(request)
    const history = notifications.get(notificationId(request)) ?? []

    const pendingDelivery =
      waits.has(request) ||
      isQueuedInput(history, notificationId(request)) ||
      (outcome?.status !== 'unavailable' && !consumed.has(request) && !delivered(history, intent))

    yield { intent, outcome, history, pendingDelivery }
  }
}

const anyNotification = notificationId(InputId.make('*'))

const requestEvents = (sql: SqlClient.SqlClient, source: ThreadId) => {
  const saved = sql`sequence, payload, output_zstd, recorded_at AS recordedAt`

  return sql<SavedRow>`
    SELECT ${saved} FROM thread_events INDEXED BY thread_events_requests
    WHERE thread_id = ${source} AND ${requestedEvent(sql)}
    UNION ALL
    SELECT ${saved} FROM thread_events INDEXED BY thread_events_delivery_settled
    WHERE thread_id = ${source} AND ${deliverySettlement(sql)}
    UNION ALL
    SELECT sequence, payload, NULL, recorded_at FROM thread_events INDEXED BY thread_events_lifecycle
    WHERE thread_id = ${source} AND ${lifecycleEvent(sql)}
    UNION ALL
    SELECT ${saved} FROM thread_events INDEXED BY thread_events_input_receipt
    WHERE thread_id = ${source} AND ${receiptEvent(sql)}
      AND json_extract(payload, '$.inputId') GLOB ${anyNotification}
      AND json_extract(payload, '$._tag') = 'InputQueued'
    UNION ALL
    SELECT ${saved} FROM thread_events
    WHERE thread_id = ${source} AND sequence IN (${threadWaitSequences(sql, sql`${source}`)})
    ORDER BY sequence
  `.pipe(Effect.flatMap((rows) => readHistoryRows(rows, 0)))
}

const senderSettled = (sql: SqlClient.SqlClient, source: ThreadId) =>
  requestEvents(sql, source).pipe(
    Effect.map(
      ({ events }) =>
        projectThreadRun(events).runId === undefined &&
        Array.from(senderRequests(events)).every(
          ({ outcome, pendingDelivery }) => outcome !== undefined && !pendingDelivery,
        ),
    ),
    Effect.orElseSucceed(() => false),
  )

export const unsettledSenders = (database: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    return yield* Effect.filter(yield* requestSources(sql), ({ source }) =>
      Effect.map(senderSettled(sql, source), (settled) => !settled),
    )
  }).pipe(Effect.provide(threadDatabaseReader(database)))
