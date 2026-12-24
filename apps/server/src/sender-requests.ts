import { pendingThreadWaits } from '@harness/agent-loop/thread-coordination'
import { isQueuedInput } from '@harness/agent-loop/thread-projections'
import { consumedThreadWaits } from '@harness/agent-loop/thread-requests'
import type { RequestOutcome, ThreadRequest } from '@harness/agent-loop/thread-requests'
import type { InputId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import { delivered } from './request-delivery.ts'
import { notificationId } from './request-intent.ts'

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
