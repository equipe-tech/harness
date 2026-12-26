import { inputRun } from '@harness/agent-loop/run-cancellation'
import { threadDatabaseReader, ThreadReadPolicy } from '@harness/agent-loop/thread-database'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Context, Effect, Layer, Option, Queue, Schedule, Schema, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'

import { waitingForAgent } from './agent-delivery.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import type { Delivery, DeliveryServices } from './request-delivery.ts'
import { notificationId, notificationTarget, requestSources } from './request-intent.ts'
import type { Policy } from './request-intent.ts'
import { senderRequests, senderSettled } from './sender-requests.ts'

const backoff = Schedule.min([Schedule.exponential('250 millis'), Schedule.spaced('30 seconds')])

const resumeSavedWait = Effect.fnUntraced(function* (
  services: DeliveryServices,
  source: ThreadId,
  history: ReadonlyArray<ThreadEvent>,
  runId: RunId | undefined,
) {
  if (runId && waitingForAgent(history, { readyRun: runId })) {
    yield* services.resumeAgent(source, { readyRun: runId }).pipe(
      Effect.retry({
        schedule: backoff,
        while: ({ reason }) => reason === 'Busy' || reason === 'Unavailable',
      }),
      Effect.catch(({ reason }) =>
        Effect.logWarning('Could not resume a saved thread wait.', { source, runId, reason }),
      ),
      Effect.forkScoped,
    )
  }
})

const restoreSender = Effect.fnUntraced(function* (
  source: ThreadId,
  project: string,
  policy: Policy,
  store: ThreadStore['Service'],
  services: DeliveryServices,
  register: (entry: Delivery) => void,
) {
  const events = yield* store.read(source)
  const { runId } = projectThreadRun(events)

  yield* resumeSavedWait(services, source, events, runId)

  for (const { intent, outcome, history, pendingDelivery } of senderRequests(events)) {
    const { request } = intent

    if (!outcome || pendingDelivery) {
      register(trackRequest(source, project, intent, true, outcome))
    } else if (runId && Option.contains(inputRun(history, notificationId(request)), runId)) {
      yield* services
        .resumeAcceptedAgent(
          source,
          notificationId(request),
          Effect.asVoid(policy.access(source, notificationTarget(intent, outcome))),
        )
        .pipe(
          Effect.catch(({ reason }) =>
            Effect.logWarning('Could not resume an accepted thread notification.', {
              source,
              request,
              reason,
            }),
          ),
        )
    }
  }
})

export const makeRequestTracker = Effect.fnUntraced(function* (
  database: string,
  store: ThreadStore['Service'],
  policy: Policy,
  services: DeliveryServices,
) {
  const active = new Map<string, Delivery>()
  const { cancel, prefetch, reconcile } = makeRequestDelivery(store, policy, services)
  const work = yield* Semaphore.make(4)
  const queue = yield* Queue.unbounded<Delivery>()
  const scope = yield* Effect.scope

  const register = (entry: Delivery) => {
    if (active.has(entry.intent.request)) {
      return
    }

    active.set(entry.intent.request, entry)

    Queue.offerUnsafe(queue, entry)
  }

  const watch = Effect.fnUntraced(function* (entry: Delivery) {
    const {
      source,
      intent: { target, request },
    } = entry

    const inbox = yield* services.changes.subscribeWorkspace(() => false, [source, target])

    const step = prefetch(entry).pipe(
      Effect.andThen(work.withPermit(entry.gate.withPermit(reconcile(entry)))),
      Effect.tapError((error) =>
        error._tag === 'WorkspaceError' && error.reason === 'Busy'
          ? Effect.void
          : Effect.logWarning('Thread request reconciliation deferred.', {
              request,
              reason: error._tag === 'WorkspaceError' ? error.reason : error.operation,
            }),
      ),
      Effect.retry(backoff),
    )

    while (!(yield* step)) {
      yield* inbox.take.pipe(Effect.timeoutOption('5 seconds'))
    }

    active.delete(request)
  }, Effect.scoped)

  const reader = yield* Layer.build(threadDatabaseReader(database))
  const sql = Context.get(reader, SqlClient.SqlClient)

  for (const { source, project } of yield* requestSources(sql)) {
    if (yield* senderSettled(sql, source)) {
      continue
    }

    const restore = restoreSender(source, project, policy, store, services, register).pipe(
      Effect.provideService(ThreadReadPolicy, () => 'Wait'),
      Effect.tapError(({ operation }) =>
        Effect.logWarning('Could not recover thread requests for this sender.', {
          source,
          operation,
        }),
      ),
    )

    yield* restore.pipe(
      Effect.catch(({ cause }) =>
        Schema.isSchemaError(cause)
          ? Effect.void
          : restore.pipe(
              Effect.retry({
                schedule: backoff,
                while: (error) => !Schema.isSchemaError(error.cause),
              }),
              Effect.ignore,
              Effect.forkScoped,
              Effect.asVoid,
            ),
      ),
    )
  }

  yield* Queue.take(queue).pipe(
    Effect.flatMap((entry) => Effect.forkIn(watch(entry), scope)),
    Effect.forever,
    Effect.forkScoped,
  )

  return { active, register, cancel }
})

export type RequestTracker = Effect.Success<ReturnType<typeof makeRequestTracker>>
