import { ThreadCoordination, WaitThread } from '@harness/agent-loop/thread-coordination'
import { userStartedRun } from '@harness/agent-loop/thread-projections'
import { requestOutcome } from '@harness/agent-loop/thread-requests'
import type { ThreadRequest } from '@harness/agent-loop/thread-requests'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { Context, Deferred, Effect, Layer, Schema, Semaphore } from 'effect'

import { makeCoordinationOperations } from './coordination-operations.ts'
import { outcomeText, trackRequest } from './request-delivery.ts'
import type { Delivery, DeliveryServices } from './request-delivery.ts'
import {
  checkWaitCycle,
  planRequest,
  recordedOutcome,
  recordedRequest,
  requestId,
} from './request-intent.ts'
import type { Policy } from './request-intent.ts'
import { makeRequestTracker } from './request-reconciliation.ts'
import type { RequestTracker } from './request-reconciliation.ts'
import { ThreadArchive } from './thread-archive.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import { ThreadOrganization } from './thread-organization.ts'

const unavailable = () =>
  new ToolFailure({ message: 'Thread request unavailable or not permitted.' })

const invalidRequest = () =>
  new ToolFailure({ message: 'Unknown thread request. Use a request ID returned to this thread.' })

const receipt = ({ request, target }: ThreadRequest) =>
  JSON.stringify({ request, input: request, thread: target, status: 'queued' })

const waitForRequest = Effect.fnUntraced(function* (
  policy: Policy,
  store: ThreadStore['Service'],
  source: ThreadId,
  request: string,
) {
  const history = yield* store.read(source)
  const intent = recordedRequest(history, request)

  if (!intent) {
    return yield* invalidRequest()
  }

  const outcome = recordedOutcome(history, request)
  const { target } = intent

  if (outcome && !outcome.targetRun) {
    return [{ content: outcomeText(target, outcome, false), guard: { coordination: { source } } }]
  }

  const guard = { coordination: { source, target } }

  if (outcome) {
    const { results } = yield* policy.access(source, target)
    const status = { content: outcomeText(target, outcome, false), guard }

    if (!results || outcome.answer === undefined) {
      return [status]
    }

    return [
      {
        content: outcomeText(target, outcome, true),
        guard: { coordination: { source, target, results: true } },
      },
      status,
    ]
  }

  const events = yield* store.read(target)

  if (requestOutcome(intent, events, false) === 'waiting') {
    yield* policy.access(source, target)

    return [{ content: JSON.stringify({ thread: target, request, status: 'waiting' }), guard }]
  }

  yield* checkWaitCycle(store, source, target)

  return []
})

const requireDelivery = (
  execution: ThreadExecution['Service'],
  creation: ThreadCreation['Service'],
): DeliveryServices => {
  const { submitAgent, agentBusy, cancelAgent, resumeAgent, resumeAcceptedAgent, changes } =
    execution

  const { placeAgent } = creation

  if (
    !submitAgent ||
    !agentBusy ||
    !cancelAgent ||
    !resumeAgent ||
    !resumeAcceptedAgent ||
    !placeAgent
  ) {
    throw new Error('Thread coordination needs a writable server.')
  }

  return {
    submitAgent,
    agentBusy,
    cancelAgent,
    resumeAgent,
    resumeAcceptedAgent,
    changes,
    place: placeAgent,
  }
}

const capacity = (active: ReadonlyMap<string, Delivery>, source: ThreadId, project: string) => {
  let sender = 0
  let total = 0

  for (const entry of active.values()) {
    if (entry.closed) {
      continue
    }

    if (entry.source === source) {
      sender++
    }

    if (entry.project === project) {
      total++
    }
  }

  return sender < 8 && total < 32
}

const makeSubmissions = (
  database: string,
  store: ThreadStore['Service'],
  policy: Policy,
  services: DeliveryServices,
  { active, register }: RequestTracker,
) => {
  const admission = Semaphore.makeUnsafe(1)

  return Effect.fnUntraced(
    function* (identity: ToolCallIdentity, name: string, args: Schema.Json) {
      const { threadId: source, runId } = identity
      const events = yield* store.read(source)

      if (!userStartedRun(events, runId)) {
        return yield* unavailable()
      }

      const prior = recordedRequest(events, requestId(identity))

      if (prior) {
        return receipt(prior)
      }

      const { event, project } = yield* planRequest(database, policy, identity, name, args)

      if (!capacity(active, source, project)) {
        return yield* new ToolFailure({
          message: 'Too many outstanding thread requests. Wait for work to finish.',
        })
      }

      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const saved = yield* store.append(source, event)

          if (saved._tag !== 'ThreadRequested') {
            return yield* unavailable()
          }

          register(trackRequest(source, project, saved, false))

          services.changes.publish(source, 'Durable')

          return receipt(saved)
        }),
      )
    },
    (effect) => admission.withPermit(effect),
  )
}

const commands = (
  database: string,
  store: ThreadStore['Service'],
  policy: Policy,
  services: DeliveryServices,
  tracker: RequestTracker,
  operations: ReturnType<typeof makeCoordinationOperations>,
) => {
  const { active, cancel } = tracker
  const submit = makeSubmissions(database, store, policy, services, tracker)

  return Effect.fnUntraced(
    function* (identity: ToolCallIdentity, name: string, args: Schema.Json) {
      const { threadId: source } = identity

      switch (name) {
        case 'start_thread':
        case 'message_thread':
          return yield* submit(identity, name, args)
        case 'wait_thread': {
          const { request } = yield* Schema.decodeUnknownEffect(WaitThread)(args)
          const [reply] = yield* waitForRequest(policy, store, source, request)

          return reply?.content ?? 'pending'
        }
        case 'cancel_thread_request': {
          const { request } = yield* Schema.decodeUnknownEffect(WaitThread)(args)
          const entry = active.get(request)

          if (!entry || entry.source !== source) {
            if (!recordedRequest(yield* store.read(source), request)) {
              return yield* invalidRequest()
            }

            return JSON.stringify({ request, status: 'unchanged' })
          }

          const status = yield* entry.gate.withPermit(cancel(entry))

          return JSON.stringify({ request, status })
        }
        default:
          return yield* operations(source, name, args)
      }
    },
    Effect.mapError((error) => (error._tag === 'ToolFailure' ? error : unavailable())),
  )
}

export const makeThreadRequests = Effect.fnUntraced(function* (database: string) {
  const policy = makeCoordination(database)
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const ready = yield* Deferred.make<ThreadCoordination['Service']['execute']>()

  const service = ThreadCoordination.of({
    allowed: (source) => policy.access(source).pipe(Effect.isSuccess),
    wait: (source, request) =>
      waitForRequest(policy, store, source, request).pipe(
        Effect.catchTag(['ThreadStoreError', 'WorkspaceError'], () => Effect.fail(unavailable())),
      ),
    execute: (identity, name, args) =>
      Effect.flatMap(Deferred.await(ready), (execute) => execute(identity, name, args)),
  })

  const connect = Effect.gen(function* () {
    const execution = yield* ThreadExecution
    const services = requireDelivery(execution, yield* ThreadCreation)

    const operations = makeCoordinationOperations(
      database,
      yield* ThreadOrganization,
      yield* ThreadArchive,
      execution.changes,
    )

    const tracker = yield* makeRequestTracker(database, store, policy, services)

    yield* Deferred.succeed(ready, commands(database, store, policy, services, tracker, operations))
  })

  return { service, connect }
})
