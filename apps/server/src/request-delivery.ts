import {
  hasQueuedUserInput,
  isQueuedInput,
  submittedInput,
  waitsForNewInput,
} from '@harness/agent-loop/thread-projections'
import type { RequestOutcome, ThreadRequest } from '@harness/agent-loop/thread-requests'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Exit, Schema, Semaphore } from 'effect'
import type { Option } from 'effect'

import type { AgentDelivery } from './agent-delivery.ts'
import type { PublishFetch } from './checkout-fetch.ts'
import { makeOutcomeDelivery, permanent } from './outcome-delivery.ts'
import { captainDiscarded, recordedOutcome, recordedRequest } from './request-intent.ts'
import type { Policy } from './request-intent.ts'
import { nextProgress, observeRequest } from './request-progress.ts'
import type { ObservedRequest } from './request-progress.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { ThreadCreation } from './thread-creation.ts'

export type DeliveryServices = AgentDelivery & {
  readonly place: ThreadCreation['Service']['placeAgent']
  readonly fetchBase: ThreadCreation['Service']['fetchAgentBase']
  readonly changes: ThreadChanges
}

export const trackRequest = (
  source: ThreadId,
  project: string,
  intent: ThreadRequest,
  recover: boolean,
  outcome?: RequestOutcome,
): Delivery => ({
  source,
  project,
  intent,
  recover,
  notify: intent.notify,
  closed: outcome !== undefined,
  placed: !intent.create,
  gate: Semaphore.makeUnsafe(1),
  placementFailures: 0,
  base: undefined,
  ended: Deferred.makeUnsafe(),
})

export type Delivery = {
  readonly source: ThreadId
  readonly project: string
  readonly intent: ThreadRequest
  readonly notify: boolean
  readonly gate: Semaphore.Semaphore
  readonly ended: Deferred.Deferred<void>
  recover: boolean
  closed: boolean
  placed: boolean
  placementFailures: number
  base: Exit.Exit<Option.Option<string>, WorkspaceError> | undefined
}

const concurrentFetches = 8

const settle = (delivery: Delivery) => {
  delivery.closed = true

  Deferred.doneUnsafe(delivery.ended, Effect.void)
}

const observeOutcome = (delivery: Delivery, history: ReadonlyArray<ThreadEvent>) => {
  const outcome = recordedOutcome(history, delivery.intent.request)

  if (outcome) {
    settle(delivery)
  }

  return outcome
}

const denied = () => new WorkspaceError({ reason: 'Unauthorized' })

const idle = (events: ReadonlyArray<ThreadEvent>) =>
  projectThreadRun(events).runId === undefined && !hasQueuedUserInput(events)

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
  active: ReadonlyMap<string, Delivery> = new Map(),
) => {
  const finish = makeOutcomeDelivery(store, policy, services, active)

  const { changes, agentBusy, submitAgent, resumeAcceptedAgent, place, fetchBase } = services

  const fetches = Semaphore.makeUnsafe(concurrentFetches)

  const close = Effect.fnUntraced(function* (delivery: Delivery, outcome: RequestOutcome) {
    const { source } = delivery
    const history = yield* store.read(source)

    if (recordedRequest(history, outcome.request) && !observeOutcome(delivery, history)) {
      yield* store.append(source, outcome)

      settle(delivery)

      changes.publish(source, 'Durable')
    }
  })

  const prefetch = Effect.fnUntraced(function* (delivery: Delivery) {
    const {
      source,
      base,
      ended,
      gate,
      intent: { target, create },
    } = delivery

    if (
      create?.checkout._tag !== 'NewWorktree' ||
      !create.checkout.fromRemote ||
      delivery.placed ||
      delivery.closed ||
      (base && Exit.isSuccess(base))
    ) {
      return
    }

    const publish: PublishFetch = (update) =>
      gate.withPermit(
        Effect.suspend(() =>
          delivery.closed ? Effect.fail(denied()) : Effect.andThen(policy.access(source), update),
        ),
      )

    const fetch = policy.access(source).pipe(
      Effect.andThen(fetchBase(target, create, publish)),
      Effect.exit,
      Effect.flatMap((fetched) =>
        Effect.sync(() => {
          delivery.base = fetched
        }),
      ),
    )

    yield* Effect.raceFirst(fetches.withPermit(fetch), Deferred.await(ended))
  })

  const prepare = Effect.fnUntraced(function* (delivery: Delivery) {
    const {
      source,
      base,
      intent: { target, request, create, title },
    } = delivery

    if (!delivery.placed && submittedInput(yield* store.read(target), request)) {
      delivery.placed = true
    }

    if (!delivery.placed && create) {
      yield* policy.access(source)

      yield* place(target, create, title, source, base).pipe(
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
    { events, state }: ObservedRequest,
  ) {
    const {
      source,
      intent: { target, request, text },
    } = delivery

    if (agentBusy(target)) {
      return
    }

    const authorize = Effect.as(policy.access(source, target), { coordination: { source, target } })

    if (state._tag === 'Running') {
      if (delivery.recover) {
        yield* resumeAcceptedAgent(target, state.inputId, authorize)

        delivery.recover = false
      }

      return
    }

    const held = waitsForNewInput(events) && isQueuedInput(events, request)

    if (state._tag === 'Queued' && idle(events) && !held) {
      yield* submitAgent(
        target,
        [{ inputId: request, text, origin: { thread: source, request, kind: 'Request' } }],
        authorize,
      )
    }
  })

  const progress = Effect.fnUntraced(function* (
    { source, intent }: Delivery,
    observed: ObservedRequest,
  ) {
    const history = yield* store.read(source)
    const next = nextProgress(intent, history, observed)

    if (next) {
      yield* store.append(source, next)

      changes.publish(source, 'Durable')
    }
  })

  const inspect = Effect.fnUntraced(function* (delivery: Delivery) {
    const { source, intent } = delivery
    const { target, request } = intent

    yield* prepare(delivery)

    const observed = yield* observeRequest(store, target, request)
    const { events, state } = observed

    if (!bound(submittedInput(events, request), source, request)) {
      return yield* denied()
    }

    if (state._tag === 'ThreadRequestClosed') {
      return yield* close(delivery, state)
    }

    yield* progress(delivery, observed)

    if (state._tag !== 'Running' || !state.asking) {
      yield* admit(delivery, observed)
    }
  })

  const fail = Effect.fnUntraced(function* (
    delivery: Delivery,
    error: WorkspaceError,
    status: 'failed' | 'unavailable',
  ) {
    const { reason } = error

    const {
      source,
      intent: { target, request },
    } = delivery

    yield* close(delivery, { _tag: 'ThreadRequestClosed', request, status, reason })

    const attributes = { threadId: source, request, target, status, reason }

    yield* Effect.logWarning('A thread request closed without a result.', attributes).pipe(
      Effect.andThen(Effect.fail(error)),
      Effect.withSpan('ThreadRequest.failed', { attributes }),
      Effect.ignore,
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

    const ending = history.some((event) => captainDiscarded(event, request))

    yield* (ending ? cancel(delivery).pipe(Effect.asVoid) : inspect(delivery)).pipe(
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

          const record = fail(delivery, error, status)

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

    return false
  })

  const cancel = Effect.fnUntraced(function* (delivery: Delivery) {
    const { source, intent } = delivery
    const { target, request } = intent
    const history = yield* store.read(source)

    if (observeOutcome(delivery, history)) {
      return 'unchanged'
    }

    const observed = yield* observeRequest(store, target, request).pipe(
      Effect.catchIf(
        (error) =>
          history.some((event) => captainDiscarded(event, request)) &&
          error.operation === 'read' &&
          Schema.isSchemaError(error.cause),
        () => Effect.succeed(undefined),
      ),
    )

    if (!observed) {
      yield* close(delivery, {
        _tag: 'ThreadRequestClosed',
        request,
        status: 'unavailable',
        reason: 'Unavailable',
      })

      return 'unchanged'
    }

    if (!submittedInput(observed.events, request)) {
      yield* close(delivery, { _tag: 'ThreadRequestClosed', request, status: 'cancelled' })

      return 'withdrawn'
    }

    const { state } = observed

    if (state._tag === 'ThreadRequestClosed') {
      yield* close(delivery, state)

      return 'unchanged'
    }

    yield* policy.access(source, target)

    return yield* services.cancelAgent(target, request, { source })
  })

  return { prefetch, reconcile, cancel }
}
