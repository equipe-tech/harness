import {
  coordinationAccessSql,
  coordinationBindings,
} from '@harness/agent-loop/coordination-append'
import { scopeAllows, sendNoticeName } from '@harness/agent-loop/coordination-tools'
import {
  coordinationScope,
  startedByUser,
  unattendedRequests,
} from '@harness/agent-loop/run-authority'
import { ThreadCoordination, WaitThread } from '@harness/agent-loop/thread-coordination'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import type { ThreadRequest } from '@harness/agent-loop/thread-requests'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import type { CaptainWork } from '@harness/contracts/captain'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer, Option, Schema, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'

import type { NoticeDelivery } from './agent-delivery.ts'
import { makeCoordinationOperations } from './coordination-operations.ts'
import { outcomeText } from './outcome-delivery.ts'
import { trackRequest } from './request-delivery.ts'
import type { Delivery, DeliveryServices } from './request-delivery.ts'
import { planRequest, recordedOutcome, recordedRequest, requestId } from './request-intent.ts'
import type { Policy } from './request-intent.ts'
import { makeRequestTracker } from './request-reconciliation.ts'
import type { RequestTracker } from './request-reconciliation.ts'
import { Rooms } from './rooms.ts'
import { ThreadArchive } from './thread-archive.ts'
import { storedThread } from './thread-attempt.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import type { ThreadLookup } from './thread-lookup.ts'
import { makeNoticeSender } from './thread-notices.ts'
import { ThreadOrganization } from './thread-organization.ts'

const unavailable = () =>
  new ToolFailure({ message: 'Thread request unavailable or not permitted.' })

const invalidRequest = () =>
  new ToolFailure({ message: 'Unknown thread request. Use a request ID returned to this thread.' })

const receipt = ({ request, target, create, notify }: ThreadRequest) =>
  JSON.stringify({
    request,
    input: request,
    thread: target,
    status: 'queued',
    ...(create && {
      note: 'This receipt does not confirm that the thread started. Check its outcome or status before you report it as started.',
    }),
    ...(notify && {
      next: 'Queued, not read yet. Finish independent work, then end your turn. Harness wakes you with the outcome. Do not poll or send this again.',
    }),
  })

const waitForRequest = Effect.fnUntraced(function* (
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

  if (outcome) {
    return {
      content: outcomeText(target, outcome),
      guard: { coordination: { source, target: outcome.targetRun && target } },
    }
  }

  return undefined
})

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

const unattendedLimit = 32

const requestAuthority = Effect.fnUntraced(function* (stored: ThreadLookup, source: ThreadId) {
  const row = yield* stored(source)

  if (Option.isSome(row) && row.value.captain === 'Former') {
    return yield* new ToolFailure({
      message: 'Only the appointed captain can start threads or send requests.',
    })
  }

  return Option.isSome(row) && row.value.captain === 'Appointed'
})

const checkLimits = (
  history: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  hasCapacity: boolean,
  captain: boolean,
): Effect.Effect<void, ToolFailure> => {
  if (!hasCapacity) {
    return new ToolFailure({
      message:
        'Too many outstanding thread requests. End your turn and continue when an outcome arrives, or cancel a request.',
    })
  }

  return (captain || !startedByUser(history, runId)) &&
    unattendedRequests(history, captain) >= unattendedLimit
    ? new ToolFailure({
        message: `This thread already sent ${unattendedLimit} requests since the last user message. Finish with what you have or report to the user.`,
      })
    : Effect.void
}

const makeSubmissions = (
  stored: ThreadLookup,
  store: ThreadStore['Service'],
  policy: Policy,
  services: DeliveryServices,
  check: ThreadCreation['Service']['checkAgent'],
  { active, register }: RequestTracker,
) => {
  const admission = Semaphore.makeUnsafe(1)

  const admit = Effect.fnUntraced(
    function* (
      source: ThreadId,
      { event, project }: Effect.Success<ReturnType<typeof planRequest>>,
    ) {
      const history = yield* store.read(source)
      const prior = recordedRequest(history, event.request)

      if (prior) {
        return receipt(prior)
      }

      const captain = yield* requestAuthority(stored, source)

      yield* checkLimits(history, event.runId, capacity(active, source, project), captain)

      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const [saved] = yield* store.appendBatch(source, [event], undefined, {
            coordination: {
              source,
              request: true,
              target: 'create' in event ? undefined : event.target,
            },
          })

          if (saved?._tag !== 'ThreadRequested') {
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

  return Effect.fnUntraced(function* (identity: ToolCallIdentity, name: string, args: Schema.Json) {
    const { threadId: source } = identity

    yield* requestAuthority(stored, source)

    const prior = recordedRequest(yield* store.read(source), requestId(identity))

    if (prior) {
      return receipt(prior)
    }

    return yield* admit(source, yield* planRequest(stored, policy, identity, name, args, check))
  })
}

const commands = (
  stored: ThreadLookup,
  store: ThreadStore['Service'],
  policy: Policy,
  services: DeliveryServices & NoticeDelivery,
  check: ThreadCreation['Service']['checkAgent'],
  tracker: RequestTracker,
  operations: ReturnType<typeof makeCoordinationOperations>,
  rooms: Rooms['Service'],
) => {
  const { active, cancel } = tracker
  const submit = makeSubmissions(stored, store, policy, services, check, tracker)
  const notify = makeNoticeSender(store, policy, services)

  const cancelRequest = Effect.fnUntraced(function* (source: ThreadId, args: Schema.Json) {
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
  })

  return Effect.fnUntraced(
    function* (identity: ToolCallIdentity, name: string, args: Schema.Json) {
      const { threadId: source, runId } = identity

      if (!scopeAllows(coordinationScope(yield* store.read(source), runId), name)) {
        return yield* unavailable()
      }

      switch (name) {
        case 'post_room':
        case 'room':
          return yield* rooms.agent(identity, name, args)
        case 'group_threads':
        case 'organize_thread':
          return yield* operations(source, name, args).pipe(Effect.ensuring(rooms.refresh))
        case sendNoticeName:
          return yield* notify(identity, args)
        case 'start_thread':
        case 'message_thread':
          return yield* submit(identity, name, args)
        case 'cancel_thread_request':
          return yield* cancelRequest(source, args)
        default:
          return yield* operations(source, name, args)
      }
    },
    Effect.mapError((error) => (error._tag === 'ToolFailure' ? error : unavailable())),
  )
}

export const makeThreadRequests = Effect.fnUntraced(function* (
  database: string,
  authority: ThreadAuthority,
  stored: ThreadLookup = (id) => storedThread(database, id),
) {
  const policy = makeCoordination(database)
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

  const reader = Context.get(
    yield* Layer.build(threadDatabaseReader(database)),
    SqlClient.SqlClient,
  )

  const ready = yield* Deferred.make<ThreadCoordination['Service']['execute']>()

  const service = ThreadCoordination.of({
    allowed: (source) =>
      reader
        .unsafe<{ readonly member: number }>(
          `SELECT EXISTS (SELECT 1 FROM room_members WHERE thread_id = ?) AS member
         WHERE EXISTS (${coordinationAccessSql})`,
          [source, ...coordinationBindings({ coordination: { source } })],
        )
        .pipe(
          Effect.match({
            onFailure: () => false,
            onSuccess: ([row]) => (row ? (row.member ? 'Room' : 'Requests') : false),
          }),
        ),
    wait: (source, request) =>
      waitForRequest(store, source, request).pipe(
        Effect.catchTag('ThreadStoreError', () => Effect.fail(unavailable())),
      ),
    execute: (identity, name, args) =>
      Effect.flatMap(Deferred.await(ready), (execute) => execute(identity, name, args)),
  })

  const cancellation = yield* Deferred.make<RequestTracker['end']>()

  const cancelCaptainRequest = (
    source: ThreadId,
    request: InputId,
    discard: Effect.Effect<CaptainWork | undefined, WorkspaceError>,
  ) => Deferred.await(cancellation).pipe(Effect.flatMap((end) => end(source, request, discard)))

  const connect = Effect.fnUntraced(function* (
    layer: ReturnType<typeof Rooms.layer> = Rooms.layer(database, authority),
  ) {
    const execution = yield* ThreadExecution
    const { placeAgent: place, fetchAgentBase: fetchBase, checkAgent } = yield* ThreadCreation
    const rooms = Context.get(yield* Layer.build(layer), Rooms)
    const services = { ...execution, place, fetchBase }

    const operations = makeCoordinationOperations(
      database,
      authority,
      yield* ThreadOrganization,
      yield* ThreadArchive,
      execution.changes,
    )

    const tracker = yield* makeRequestTracker(database, store, policy, services)

    yield* Deferred.succeed(cancellation, tracker.end)

    yield* Deferred.succeed(
      ready,
      commands(stored, store, policy, services, checkAgent, tracker, operations, rooms),
    )

    return rooms
  })

  return { service, connect, cancelCaptainRequest }
})
