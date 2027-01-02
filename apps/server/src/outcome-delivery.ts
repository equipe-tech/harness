import { notificationId } from '@harness/agent-loop/request-waits'
import { runMayCoordinate } from '@harness/agent-loop/run-authority'
import { inputRun } from '@harness/agent-loop/run-cancellation'
import { pendingThreadWaits } from '@harness/agent-loop/thread-coordination'
import {
  hasQueuedUserInput,
  isQueuedInput,
  submittedInput,
} from '@harness/agent-loop/thread-projections'
import type { RequestOutcome, ThreadRequest } from '@harness/agent-loop/thread-requests'
import { requestWaited } from '@harness/agent-loop/thread-requests'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import { requestFailureText } from '@harness/contracts/request-failure'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Option, Struct } from 'effect'

import { waitingForAgent } from './agent-delivery.ts'
import type { AgentInput } from './agent-delivery.ts'
import type { Delivery, DeliveryServices } from './request-delivery.ts'
import { captainDiscarded, recordedOutcome } from './request-intent.ts'
import type { Policy } from './request-intent.ts'

export const permanent = (error: WorkspaceError) =>
  error.reason !== 'Busy' && error.reason !== 'Unavailable'

const refusals = new Set<WorkspaceError['reason']>([
  'Unauthorized',
  'NotFound',
  'Archived',
  'InvalidInput',
])

const undeliverable = (error: { readonly _tag: string }): error is WorkspaceError =>
  error instanceof WorkspaceError && refusals.has(error.reason)

const waitFor = (events: ReadonlyArray<ThreadEvent>, request: InputId) =>
  pendingThreadWaits(events).some((wait) => wait.request === request)

export const outcomeText = (target: ThreadId, outcome: RequestOutcome) =>
  JSON.stringify({
    thread: target,
    request: outcome.request,
    status: outcome.status,
    reason: outcome.reason && requestFailureText(outcome.reason),
    run: outcome.targetRun,
    answer: outcome.answer,
  })

const skipped = (events: ReadonlyArray<ThreadEvent>, request: InputId) =>
  events.some((event) => event._tag === 'ThreadNotificationSkipped' && event.request === request)

const delivered = (events: ReadonlyArray<ThreadEvent>, { notify, intent: { request } }: Delivery) =>
  !notify ||
  skipped(events, request) ||
  Option.isSome(inputRun(events, notificationId(request))) ||
  requestWaited(events, request)

const deliverable = (
  events: ReadonlyArray<ThreadEvent>,
  delivery: Delivery,
  awaited: ReadonlySet<InputId>,
) => {
  const { request } = delivery.intent
  const inputId = notificationId(request)

  return (
    awaited.has(request) &&
    !delivered(events, delivery) &&
    !waitFor(events, request) &&
    (!submittedInput(events, inputId) || isQueuedInput(events, inputId))
  )
}

const queuedNotice = (events: ReadonlyArray<ThreadEvent>, request: InputId) => {
  const input = submittedInput(events, notificationId(request))

  return input?._tag === 'InputQueued' ? input : undefined
}

const mayWakeWithAuthority = (
  events: ReadonlyArray<ThreadEvent>,
  { request, runId }: ThreadRequest,
) => {
  const queued = queuedNotice(events, request)

  return queued ? queued.mayCoordinate === true : runMayCoordinate(events, runId)
}

type Notice = { readonly input: AgentInput; readonly answeredBy: ReadonlyArray<ThreadId> }

export const makeOutcomeDelivery = (
  store: ThreadStore['Service'],
  policy: Policy,
  { agentBusy, submitAgent, resumeAgent, cancelAgent }: DeliveryServices,
  active: ReadonlyMap<string, Delivery>,
) => {
  const permitted = (source: ThreadId, target?: ThreadId) =>
    policy.access(source, target).pipe(
      Effect.as(true),
      Effect.catchIf(
        ({ reason }) => reason === 'Unauthorized',
        () => Effect.succeed(false),
      ),
    )

  const notice = Effect.fnUntraced(function* (
    history: ReadonlyArray<ThreadEvent>,
    { source, intent: { target, request } }: Delivery,
    outcome: RequestOutcome,
    mayCoordinate: boolean,
  ): Effect.fn.Return<Notice | undefined, WorkspaceError> {
    const status = outcomeText(target, Struct.omit(outcome, ['answer']))
    const queued = queuedNotice(history, request)
    const saved = queued?.text ?? outcomeText(target, outcome)
    const readable = saved === status || (yield* permitted(source, target))

    if (queued && !readable) {
      return undefined
    }

    const text = readable ? saved : status

    return {
      input: {
        inputId: notificationId(request),
        text,
        origin: { thread: target, request, kind: 'Outcome' },
        ...(mayCoordinate && { mayCoordinate }),
      },
      answeredBy: text === status ? [] : [target],
    }
  })

  const joinedNotices = Effect.fnUntraced(function* (
    history: ReadonlyArray<ThreadEvent>,
    { source, intent }: Delivery,
    mayCoordinate: boolean,
  ) {
    const awaited = yield* store.awaitedRequests(source)
    const joined: Array<Notice> = []

    for (const entry of active.values()) {
      const outcome = entry.source === source && recordedOutcome(history, entry.intent.request)

      if (
        outcome &&
        entry.intent.request !== intent.request &&
        deliverable(history, entry, awaited) &&
        mayWakeWithAuthority(history, entry.intent) === mayCoordinate
      ) {
        const other = yield* notice(history, entry, outcome, mayCoordinate)

        joined.push(...(other ? [other] : []))
      }
    }

    return joined
  })

  const withdrawNotification = ({ source, intent: { target, request } }: Delivery) =>
    cancelAgent(source, notificationId(request), {
      source: target,
      queuedOnly: true,
      outcomeOf: request,
    })

  const refuse = (delivery: Delivery) =>
    withdrawNotification(delivery).pipe(
      Effect.andThen(
        store.append(delivery.source, {
          _tag: 'ThreadNotificationSkipped',
          request: delivery.intent.request,
        }),
      ),
      Effect.as(true),
    )

  const notify = Effect.fnUntraced(function* (
    delivery: Delivery,
    history: ReadonlyArray<ThreadEvent>,
    outcome: RequestOutcome,
  ) {
    const { source, intent } = delivery

    yield* policy.access(source)

    if (hasQueuedUserInput(history) || !(yield* store.wakesOnOutcome(source))) {
      return false
    }

    const mayCoordinate = mayWakeWithAuthority(history, intent)
    const own = yield* notice(history, delivery, outcome, mayCoordinate)

    if (!own) {
      return yield* refuse(delivery)
    }

    const joined = yield* joinedNotices(history, delivery, mayCoordinate)
    const notices = [own, ...joined]
    const target = notices.flatMap(({ answeredBy }) => answeredBy)
    const outcomes = notices.map(({ input }) => input.origin.request)

    yield* submitAgent(
      source,
      [own.input, ...joined.map(({ input }) => input)],
      Effect.as(policy.access(source), { coordination: { source, target, outcomes } }),
    )

    return true
  })

  const clearDelivered = Effect.fnUntraced(function* (
    delivery: Delivery,
    history: ReadonlyArray<ThreadEvent>,
  ) {
    const { source, intent } = delivery

    if (isQueuedInput(history, notificationId(intent.request))) {
      yield* withdrawNotification(delivery)
    }

    if (requestWaited(history, intent.request) && !skipped(history, intent.request)) {
      yield* store.append(source, {
        _tag: 'ThreadNotificationSkipped',
        request: intent.request,
      })
    }
  })

  const finish = Effect.fnUntraced(function* (
    delivery: Delivery,
    history: ReadonlyArray<ThreadEvent>,
    outcome: RequestOutcome,
  ) {
    const { source, intent } = delivery

    if (history.some((event) => captainDiscarded(event, intent.request))) {
      yield* clearDelivered(delivery, history)

      return true
    }

    if (waitFor(history, intent.request)) {
      if (!agentBusy(source) && waitingForAgent(history)) {
        yield* resumeAgent(source)
      }

      return false
    }

    if (delivered(history, delivery)) {
      yield* clearDelivered(delivery, history)

      return true
    }

    if (!(yield* store.awaitedRequests(source)).has(intent.request)) {
      return delivered(yield* store.read(source), delivery) || (yield* refuse(delivery))
    }

    if (agentBusy(source)) {
      return false
    }

    return yield* notify(delivery, history, outcome).pipe(
      Effect.catchIf(undeliverable, (error) =>
        Effect.gen(function* () {
          const lostAnswer = error.reason === 'Unauthorized' && (yield* permitted(source))

          return lostAnswer ? false : yield* refuse(delivery)
        }),
      ),
    )
  })

  return finish
}
