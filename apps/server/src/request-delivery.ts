import { inputRun } from '@harness/agent-loop/run-cancellation'
import { pendingThreadWaits } from '@harness/agent-loop/thread-coordination'
import {
  hasQueuedUserInput,
  isQueuedInput,
  submittedInput,
} from '@harness/agent-loop/thread-projections'
import { requestOutcome, requestWaited } from '@harness/agent-loop/thread-requests'
import type { RequestOutcome, ThreadRequest } from '@harness/agent-loop/thread-requests'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Option, Semaphore } from 'effect'

import { waitingForAgent } from './agent-delivery.ts'
import type { AgentDelivery } from './agent-delivery.ts'
import {
  notificationId,
  notificationTarget,
  recordedOutcome,
  recordedRequest,
} from './request-intent.ts'
import type { Policy } from './request-intent.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { ThreadCreation } from './thread-creation.ts'

export type DeliveryServices = Required<AgentDelivery> & {
  readonly place: NonNullable<ThreadCreation['Service']['placeAgent']>
  readonly changes: ThreadChanges
}

export const trackRequest = (
  source: ThreadId,
  project: string,
  intent: ThreadRequest,
  recover: boolean,
  outcome?: RequestOutcome,
) => ({
  source,
  project,
  intent,
  recover,
  closed: outcome !== undefined,
  placed: !intent.create,
  gate: Semaphore.makeUnsafe(1),
  placementFailures: 0,
})

export type Delivery = ReturnType<typeof trackRequest>

const observeOutcome = (delivery: Delivery, history: ReadonlyArray<ThreadEvent>) => {
  const outcome = recordedOutcome(history, delivery.intent.request)

  if (outcome) {
    delivery.closed = true
  }

  return outcome
}

const permanent = (error: WorkspaceError) =>
  error.reason !== 'Busy' && error.reason !== 'Unavailable'

const denied = () => new WorkspaceError({ reason: 'Unauthorized' })

const idle = (events: ReadonlyArray<ThreadEvent>) =>
  projectThreadRun(events).runId === undefined && !hasQueuedUserInput(events)

const waitFor = (events: ReadonlyArray<ThreadEvent>, request: InputId) =>
  pendingThreadWaits(events).some((wait) => wait.request === request)

export const outcomeText = (target: ThreadId, outcome: RequestOutcome, results: boolean) =>
  JSON.stringify({
    thread: target,
    request: outcome.request,
    status: outcome.status,
    run: outcome.targetRun,
    answer: results ? outcome.answer : undefined,
  })

export const delivered = (events: ReadonlyArray<ThreadEvent>, intent: ThreadRequest) =>
  !intent.notify ||
  requestWaited(events, intent.request) ||
  Option.isSome(inputRun(events, notificationId(intent.request))) ||
  events.some(
    (event) => event._tag === 'ThreadNotificationSkipped' && event.request === intent.request,
  )

const bound = (prior: ReturnType<typeof submittedInput>, source: ThreadId, request: InputId) =>
  !prior ||
  (prior._tag === 'InputQueued' &&
    prior.origin?.thread === source &&
    prior.origin.request === request &&
    prior.origin.kind === 'Request')

export const makeRequestDelivery = (
  store: ThreadStore['Service'],
  policy: Policy,
  services: DeliveryServices,
) => {
  const { changes, agentBusy, submitAgent, resumeAcceptedAgent, resumeAgent, place } = services

  const close = Effect.fnUntraced(function* (delivery: Delivery, outcome: RequestOutcome) {
    const { source } = delivery
    const history = yield* store.read(source)

    if (recordedRequest(history, outcome.request) && !observeOutcome(delivery, history)) {
      yield* store.append(source, outcome)

      delivery.closed = true

      changes.publish(source, 'Durable')
    }
  })

  const prepare = Effect.fnUntraced(function* (delivery: Delivery) {
    const {
      source,
      intent: { target, request, create, title },
    } = delivery

    if (!delivery.placed && submittedInput(yield* store.read(target), request)) {
      delivery.placed = true
    }

    if (!delivery.placed && create && title) {
      yield* policy.access(source)

      yield* place(target, create, title, source).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (error.reason === 'Unavailable') {
              delivery.placementFailures++
            }
          }),
        ),
      )

      delivery.placed = true

      changes.publish(source, 'Interactive')

      changes.publish(target, 'Interactive')
    }

    return yield* policy.access(source, target)
  })

  const admit = Effect.fnUntraced(function* (
    delivery: Delivery,
    events: ReadonlyArray<ThreadEvent>,
  ) {
    const {
      source,
      intent: { target, request, text },
    } = delivery

    if (agentBusy(target)) {
      return
    }

    const authorize = Effect.as(policy.access(source, target), { coordination: { source, target } })

    if (Option.isSome(inputRun(events, request))) {
      if (delivery.recover) {
        yield* resumeAcceptedAgent(target, request, authorize)

        delivery.recover = false
      }

      return
    }

    if (idle(events)) {
      yield* submitAgent(
        target,
        request,
        text,
        { thread: source, request, kind: 'Request' },
        authorize,
      )
    }
  })

  const progress = Effect.fnUntraced(function* (
    { source, intent: { request } }: Delivery,
    events: ReadonlyArray<ThreadEvent>,
    state: 'waiting' | 'pending',
  ) {
    const targetRun = Option.getOrUndefined(inputRun(events, request))

    if (!targetRun) {
      return
    }

    const history = yield* store.read(source)
    const status = state === 'waiting' ? 'waiting' : 'running'

    const prior = history.findLast(
      (event) => event._tag === 'ThreadRequestProgress' && event.request === request,
    )

    if (prior?._tag !== 'ThreadRequestProgress' || prior.status !== status) {
      yield* store.append(source, { _tag: 'ThreadRequestProgress', request, status, targetRun })

      changes.publish(source, 'Durable')
    }

    return status === 'waiting' && waitingForAgent(history) && waitFor(history, request)
  })

  const inspect = Effect.fnUntraced(function* (delivery: Delivery) {
    const { source, intent } = delivery
    const { target, request } = intent
    const { results } = yield* prepare(delivery)
    const events = yield* store.read(target)
    const prior = submittedInput(events, request)

    if (!bound(prior, source, request)) {
      return yield* denied()
    }

    const state = requestOutcome(intent, events, results)

    if (typeof state === 'object') {
      return yield* close(delivery, state)
    }

    const wake = yield* progress(delivery, events, state)

    if (state === 'pending') {
      yield* admit(delivery, events)
    }

    return wake
  })

  const notify = Effect.fnUntraced(function* (
    delivery: Delivery,
    history: ReadonlyArray<ThreadEvent>,
    outcome: RequestOutcome,
  ) {
    const { source, intent } = delivery
    const { target, request } = intent
    const recipient = notificationTarget(intent, outcome)
    const { results } = yield* policy.access(source, recipient)

    if (!idle(history)) {
      return false
    }

    const authorize = Effect.gen(function* () {
      const events = yield* store
        .read(source)
        .pipe(Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })))

      if (requestWaited(events, request)) {
        return yield* denied()
      }

      const latest = yield* policy.access(source, recipient)

      const share = results && outcome.answer !== undefined

      if (share && !latest.results) {
        return yield* denied()
      }

      return { coordination: { source, target: recipient, results: share } }
    })

    yield* submitAgent(
      source,
      notificationId(request),
      outcomeText(target, outcome, results),
      { thread: target, request, kind: 'Outcome' },
      authorize,
    )

    return true
  })

  const withdrawNotification = ({ source, intent: { target, request } }: Delivery) =>
    services.cancelAgent(source, notificationId(request), {
      source: target,
      queuedOnly: true,
      outcomeOf: request,
    })

  const finish = Effect.fnUntraced(function* (
    delivery: Delivery,
    history: ReadonlyArray<ThreadEvent>,
    outcome: RequestOutcome,
  ) {
    const { source, intent } = delivery

    if (waitFor(history, intent.request)) {
      if (!agentBusy(source) && waitingForAgent(history)) {
        yield* resumeAgent(source)
      }

      return false
    }

    if (delivered(history, intent) || outcome.status === 'unavailable') {
      if (isQueuedInput(history, notificationId(intent.request))) {
        yield* withdrawNotification(delivery)
      }

      return true
    }

    if (agentBusy(source)) {
      return false
    }

    return yield* notify(delivery, history, outcome).pipe(
      Effect.catchIf(permanent, () =>
        withdrawNotification(delivery).pipe(
          Effect.andThen(
            store.append(source, { _tag: 'ThreadNotificationSkipped', request: intent.request }),
          ),
          Effect.as(true),
        ),
      ),
    )
  })

  const reconcile = Effect.fnUntraced(function* (delivery: Delivery) {
    const {
      source,
      intent: { request },
    } = delivery

    const history = yield* store.read(source)

    if (!recordedRequest(history, request)) {
      return true
    }

    const outcome = observeOutcome(delivery, history)

    if (outcome) {
      return yield* finish(delivery, history, outcome)
    }

    const wake = yield* inspect(delivery).pipe(
      Effect.catchIf(
        (error): error is WorkspaceError =>
          error._tag === 'WorkspaceError' && (permanent(error) || delivery.placementFailures >= 3),
        (error) => {
          const status =
            error.reason === 'Unauthorized' ||
            error.reason === 'NotFound' ||
            error.reason === 'Archived'
              ? 'unavailable'
              : 'failed'

          const record = close(delivery, { _tag: 'ThreadRequestClosed', request, status })

          if (error.reason !== 'Unauthorized') {
            return record
          }

          return services
            .cancelAgent(delivery.intent.target, request, { source, queuedOnly: true })
            .pipe(
              Effect.catchIf(
                ({ reason }) => reason === 'NotFound',
                () => Effect.void,
              ),
              Effect.andThen(record),
            )
        },
      ),
    )

    if (wake && !agentBusy(source)) {
      yield* resumeAgent(source)
    }

    return false
  })

  const cancel = Effect.fnUntraced(function* (delivery: Delivery) {
    const { source, intent } = delivery
    const { target, request } = intent
    const history = yield* store.read(source)

    if (observeOutcome(delivery, history)) {
      return 'unchanged'
    }

    const events = yield* store.read(target)

    if (!submittedInput(events, request)) {
      yield* close(delivery, { _tag: 'ThreadRequestClosed', request, status: 'cancelled' })

      return 'withdrawn'
    }

    yield* policy.access(source, target)

    return yield* services.cancelAgent(target, request, { source })
  })

  return { reconcile, cancel }
}
