import { awaitedRequests, saveRequestWait } from '@harness/agent-loop/request-waits'
import { runInputs } from '@harness/agent-loop/run-authority'
import { isInvitationWait, pendingThreadWaits } from '@harness/agent-loop/thread-coordination'
import {
  threadDatabaseReader,
  threadDatabaseWriter,
  ThreadReadPolicy,
} from '@harness/agent-loop/thread-database'
import { submittedInput } from '@harness/agent-loop/thread-projections'
import { isInvitation } from '@harness/agent-loop/thread-requests'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import { ThreadStoreError } from '@harness/agent-loop/thread-store'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Queue, Schedule, Schema, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'

import { waitingForAgent } from './agent-delivery.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import type { Delivery, DeliveryServices } from './request-delivery.ts'
import { recordedRequest, requestSources } from './request-intent.ts'
import type { Policy } from './request-intent.ts'
import { missingCapacity, senderSettled, unsettledRequests } from './sender-requests.ts'

const backoff = Schedule.min([Schedule.exponential('250 millis'), Schedule.spaced('30 seconds')])

const permanent = new Set<WorkspaceError['reason']>(['Unauthorized', 'NotFound', 'Archived'])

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

const includesInvitationOutcome = (history: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  runInputs(history, runId).some(
    (input) =>
      input?._tag === 'InputQueued' &&
      input.origin?.kind === 'Outcome' &&
      (isInvitation(input.origin) || isInvitationWait(history, input.origin.request)),
  )

const resumeAcceptedOutcome = Effect.fnUntraced(function* (
  services: DeliveryServices,
  policy: Policy,
  source: ThreadId,
  history: ReadonlyArray<ThreadEvent>,
  runId: RunId | undefined,
) {
  const first = history.find((event) => event._tag === 'InputAccepted' && event.runId === runId)

  if (first?._tag !== 'InputAccepted') {
    return
  }

  const { inputId } = first
  const input = submittedInput(history, inputId)

  if (
    input?._tag === 'InputQueued' &&
    input.origin?.kind === 'Outcome' &&
    !includesInvitationOutcome(history, first.runId)
  ) {
    const resume = services.resumeAcceptedAgent(
      source,
      inputId,
      Effect.asVoid(policy.access(source)),
    )

    yield* resume.pipe(
      Effect.catch(({ reason }) =>
        Effect.logWarning('Could not resume an accepted thread notification.', {
          source,
          inputId,
          reason,
        }).pipe(
          Effect.andThen(
            permanent.has(reason)
              ? Effect.void
              : resume.pipe(
                  Effect.retry({
                    schedule: backoff,
                    while: (error) => !permanent.has(error.reason),
                  }),
                  Effect.ignore,
                  Effect.forkScoped,
                ),
          ),
        ),
      ),
    )
  }
})

const awaitParkedRequests = Effect.fnUntraced(function* (
  database: string,
  sql: SqlClient.SqlClient,
  source: ThreadId,
  history: ReadonlyArray<ThreadEvent>,
) {
  const awaited = new Set(yield* awaitedRequests(sql, source))

  for (const { request } of pendingThreadWaits(history)) {
    const intent = recordedRequest(history, request)

    if (intent && !isInvitation(intent) && !awaited.has(intent.request)) {
      yield* Effect.flatMap(SqlClient.SqlClient, (writer) =>
        saveRequestWait(writer, source, intent),
      ).pipe(
        Effect.provide(threadDatabaseWriter(database)),
        Effect.mapError((cause) => new ThreadStoreError({ operation: 'append', cause })),
      )

      awaited.add(intent.request)
    }
  }

  return awaited
})

const restoreSender = Effect.fnUntraced(function* (
  database: string,
  sql: SqlClient.SqlClient,
  source: ThreadId,
  project: string,
  policy: Policy,
  store: ThreadStore['Service'],
  services: DeliveryServices,
  register: (entry: Delivery) => void,
) {
  const events = yield* store.read(source)
  const { runId } = projectThreadRun(events)
  const awaited = yield* awaitParkedRequests(database, sql, source, events)

  yield* resumeSavedWait(services, source, events, runId)

  yield* resumeAcceptedOutcome(services, policy, source, events, runId)

  for (const { intent, outcome } of unsettledRequests(events, awaited)) {
    const entry = trackRequest(source, project, intent, true, outcome)

    register({
      ...entry,
      notify: !isInvitation(intent) && (entry.notify || awaited.has(intent.request)),
    })
  }
})

type Recovery = { readonly outstanding: number; readonly project: string }

const capacity = (
  active: ReadonlyMap<string, Delivery>,
  recovering: ReadonlyMap<ThreadId, Recovery>,
  source: ThreadId,
  project: string,
  count: number,
) => {
  let sender = recovering.get(source)?.outstanding ?? 0
  let total = 0

  for (const entry of recovering.values()) {
    if (entry.project === project) {
      total += entry.outstanding
    }
  }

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

  return sender + count <= 8 && total + count <= 32
}

export const makeRequestTracker = Effect.fnUntraced(function* (
  database: string,
  store: ThreadStore['Service'],
  policy: Policy,
  services: DeliveryServices,
) {
  const active = new Map<string, Delivery>()
  const recovering = new Map<ThreadId, Recovery>()
  const { cancel, prefetch, reconcile } = makeRequestDelivery(store, policy, services, active)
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

    let reported: string | undefined

    const report = Effect.fnUntraced(function* (reason: string) {
      if (reason !== 'Busy' && reason !== reported) {
        reported = reason

        yield* Effect.logWarning('Thread request reconciliation deferred.', { request, reason })
      }
    })

    const step = prefetch(entry).pipe(
      Effect.andThen(work.withPermit(entry.gate.withPermit(reconcile(entry)))),
      Effect.tapError((error) =>
        report(error._tag === 'WorkspaceError' ? error.reason : error.operation),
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

    const restore = restoreSender(
      database,
      sql,
      source,
      project,
      policy,
      store,
      services,
      register,
    ).pipe(
      Effect.provideService(ThreadReadPolicy, () => 'Wait'),
      Effect.tapError(({ operation }) =>
        Effect.logWarning('Could not recover thread requests for this sender.', {
          source,
          operation,
        }),
      ),
    )

    yield* restore.pipe(
      Effect.catch(
        Effect.fnUntraced(function* ({ cause }) {
          const outstanding = yield* missingCapacity(sql, source).pipe(
            Effect.tapError(() =>
              Effect.logWarning('Could not count outstanding thread requests for this sender.', {
                source,
              }),
            ),
            Effect.orElseSucceed(() => Number.POSITIVE_INFINITY),
          )

          if (outstanding) {
            recovering.set(source, { project, outstanding })
          }

          if (!Schema.isSchemaError(cause)) {
            yield* restore.pipe(
              Effect.tap(() => Effect.sync(() => recovering.delete(source))),
              Effect.retry({
                schedule: backoff,
                while: (error) => !Schema.isSchemaError(error.cause),
              }),
              Effect.ignore,
              Effect.forkScoped,
              Effect.asVoid,
            )
          }
        }),
      ),
    )
  }

  yield* Queue.take(queue).pipe(
    Effect.flatMap((entry) => Effect.forkIn(watch(entry), scope)),
    Effect.forever,
    Effect.forkScoped,
  )

  return {
    active,
    register,
    cancel,
    capacity: (source: ThreadId, project: string, count = 1) =>
      capacity(active, recovering, source, project, count),
  }
})

export type RequestTracker = Effect.Success<ReturnType<typeof makeRequestTracker>>
