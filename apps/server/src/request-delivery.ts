import { coordinationCheck } from '@harness/agent-loop/coordination-append'
import { queuedInvitationReports } from '@harness/agent-loop/run-cancellation'
import {
  hasQueuedUserInput,
  isQueuedInput,
  submittedInput,
  waitsForNewInput,
} from '@harness/agent-loop/thread-projections'
import type { RequestOutcome, ThreadRequest } from '@harness/agent-loop/thread-requests'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Exit, Option } from 'effect'
import { Deferred, Effect, Semaphore } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { AgentDelivery } from './agent-delivery.ts'
import { memberStopped } from './board-dispatch.ts'
import { makeOutcomeDelivery, permanent } from './outcome-delivery.ts'
import { admissionDenied, waitingForPeers } from './peer-admission.ts'
import { recordedOutcome, recordedRequest } from './request-intent.ts'
import type { Policy } from './request-intent.ts'
import { requestPlacement } from './request-placement.ts'
import { nextProgress, observeRequest } from './request-progress.ts'
import type { ObservedRequest } from './request-progress.ts'
import { withdrawOnClose } from './request-wait-cancellation.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { ThreadCreation } from './thread-creation.ts'

export type DeliveryServices = AgentDelivery & {
  readonly place: ThreadCreation['Service']['placeAgent']
  readonly fetchBase: ThreadCreation['Service']['fetchAgentBase']
  readonly releaseAgent?: ThreadCreation['Service']['releaseAgent']
  readonly changes: ThreadChanges
  readonly invitationReader?: SqlClient.SqlClient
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

const idle = (events: ReadonlyArray<ThreadEvent>) =>
  projectThreadRun(events).runId === undefined && !hasQueuedUserInput(events)

const bound = (
  prior: ReturnType<typeof submittedInput>,
  source: ThreadId,
  { request, invitation }: ThreadRequest,
) =>
  !prior ||
  (prior._tag === 'InputQueued' &&
    prior.origin?.thread === source &&
    prior.origin.request === request &&
    prior.origin.invitation === invitation &&
    prior.origin.kind === 'Request')

const stoppedByUser = ({ invitationReader }: DeliveryServices, { intent }: Delivery) =>
  invitationReader && !intent.invitation
    ? memberStopped(invitationReader, intent.target).pipe(
        Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })),
      )
    : Effect.succeed(false)

const authorizeDelivery = Effect.fnUntraced(function* (
  policy: Policy,
  services: DeliveryServices,
  delivery: Delivery,
  runId?: RunId,
  inputId?: InputId,
) {
  const {
    source,
    intent: { target, invitation, request },
  } = delivery

  if (!invitation) {
    yield* policy.access(source, target)

    if (!runId && (yield* stoppedByUser(services, delivery))) {
      return yield* new WorkspaceError({ reason: 'Busy' })
    }

    return { coordination: { source, target } }
  }

  if (!services.invitationReader) {
    return yield* admissionDenied()
  }

  const guard = {
    coordination: {
      source,
      target,
      invitation: {
        target,
        objective: invitation,
        request,
        ...(runId && { runId }),
        ...(inputId && { inputId }),
      },
    },
  }

  const { query, params } = coordinationCheck(guard)

  const [permitted] = yield* services.invitationReader
    .unsafe(query, params)
    .pipe(Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })))

  if (!permitted) {
    return yield* admissionDenied()
  }

  return guard
})

export const makeRequestDelivery = (
  store: ThreadStore['Service'],
  policy: Policy,
  services: DeliveryServices,
  active: ReadonlyMap<string, Delivery> = new Map(),
) => {
  const finish = makeOutcomeDelivery(store, policy, services, active)

  const { changes, agentBusy, submitAgent, resumeAcceptedAgent } = services

  const { prepare, prefetch } = requestPlacement(store, policy, services)

  const close = Effect.fnUntraced(function* (
    delivery: Delivery,
    outcome: RequestOutcome,
    events?: ReadonlyArray<ThreadEvent>,
  ) {
    const { source } = delivery
    const history = yield* store.read(source)
    const saved = recordedRequest(history, outcome.request)

    if (saved && !observeOutcome(delivery, history)) {
      yield* withdrawOnClose(services.cancelAgent, delivery, outcome, events)

      if (!delivery.placed && saved.invitation && saved.create?.inputId === saved.request) {
        yield* services.releaseAgent?.(saved.target, saved.create) ?? Effect.void
      }

      yield* store.append(source, outcome)

      settle(delivery)

      changes.publish(source, 'Durable')

      if (saved.invitation) {
        changes.recheckBoard({ objective: saved.invitation })
      }
    }
  })

  const continueInvitation = Effect.fnUntraced(function* (
    delivery: Delivery,
    events: ReadonlyArray<ThreadEvent>,
  ) {
    const { source, intent } = delivery
    const [pending] = queuedInvitationReports(events, source, intent)

    if (!pending?.origin || !idle(events)) {
      return
    }

    const { inputId, origin, text } = pending
    const guard = authorizeDelivery(policy, services, delivery, undefined, inputId)

    yield* submitAgent(intent.target, [{ inputId, origin, text }], guard)
  })

  const start = Effect.fnUntraced(function* (
    delivery: Delivery,
    events: ReadonlyArray<ThreadEvent>,
  ) {
    const {
      source,
      intent: { target, request, text, invitation },
    } = delivery

    if (yield* stoppedByUser(services, delivery)) {
      if (isQueuedInput(events, request)) {
        yield* services.cancelAgent(target, request, { source, queuedOnly: true })
      }

      return yield* close(
        delivery,
        { _tag: 'ThreadRequestClosed', request, status: 'cancelled' },
        events,
      )
    }

    yield* submitAgent(
      target,
      [
        {
          inputId: request,
          text,
          origin: { thread: source, request, kind: 'Request', ...(invitation && { invitation }) },
        },
      ],
      authorizeDelivery(policy, services, delivery),
    )
  })

  const admit = Effect.fnUntraced(function* (
    delivery: Delivery,
    { events, state }: ObservedRequest,
  ) {
    const {
      intent: { target, request, invitation },
    } = delivery

    if (agentBusy(target)) {
      return
    }

    if (state._tag === 'Running') {
      if (delivery.recover) {
        yield* resumeAcceptedAgent(
          target,
          state.inputId,
          authorizeDelivery(policy, services, delivery, state.runId, state.inputId),
        )

        delivery.recover = false
      }

      return
    }

    if (state._tag === 'Held') {
      return yield* invitation ? continueInvitation(delivery, events) : Effect.void
    }

    const held = waitsForNewInput(events) && isQueuedInput(events, request)

    if (idle(events) && !held) {
      yield* start(delivery, events)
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

    if (yield* waitingForPeers(services.invitationReader, delivery)) {
      return
    }

    const observed = yield* observeRequest(store, target, request)
    const { events, state } = observed

    if (!bound(submittedInput(events, request), source, intent)) {
      return yield* admissionDenied()
    }

    if (state._tag === 'ThreadRequestClosed') {
      return yield* close(delivery, state, events)
    }

    if (intent.invitation && state._tag !== 'Running') {
      const first = events.find(
        (event) => event._tag === 'InputAccepted' && event.inputId === request,
      )

      const run = first?._tag === 'InputAccepted' ? first.runId : undefined

      yield* authorizeDelivery(policy, services, delivery, run)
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

    yield* inspect(delivery).pipe(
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

          return fail(delivery, error, status)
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

    const events = yield* store.read(target)

    const prior = submittedInput(events, request)

    if (!prior) {
      yield* close(delivery, { _tag: 'ThreadRequestClosed', request, status: 'cancelled' }, events)

      return 'withdrawn'
    }

    yield* policy.access(source, target)

    if (!bound(prior, source, intent)) {
      return 'unchanged'
    }

    const result = yield* services.cancelAgent(target, request, { source })

    if (intent.invitation) {
      const observed = yield* observeRequest(store, target, request)

      if (observed.state._tag === 'ThreadRequestClosed' && observed.state.status === 'cancelled') {
        yield* close(delivery, observed.state, observed.events)
      }
    }

    return result
  })

  return { prefetch, reconcile, cancel }
}
