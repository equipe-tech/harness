import {
  finishRoomDelivery,
  nextRoomDelivery,
  pendingRoomDeliveries,
  queuedRoomDeliveries,
  roomDeliveryMember,
} from '@harness/agent-loop/room-deliveries'
import { threadDatabaseReader, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { projectPendingQuestion, projectThreadRun } from '@harness/agent-loop/thread-status'
import { readInputReceiptEvents, ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import type { RoomId, RoomPostId } from '@harness/contracts/room'
import { CheckoutFailure } from '@harness/contracts/workspace-repair'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Context, Duration, Effect, FiberMap, Layer, Schedule, Schema } from 'effect'
import type { Scope } from 'effect'
import { SqlClient } from 'effect/sql'

import { latestRunEvents } from './coordination-progress.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import { unavailable } from './workspace-unavailable.ts'

type Pending = Parameters<typeof finishRoomDelivery>[1]

type State = Parameters<typeof finishRoomDelivery>[2]

type Listener = (room: RoomId, post: RoomPostId) => void

const sent = { state: 'Sent' } satisfies State
const left = { state: 'Left' } satisfies State
const question = { state: 'Question' } satisfies State

const failed = (reason: Extract<State, { state: 'Failed' }>['reason']): State => ({
  state: 'Failed',
  reason,
})

const failureState = (reason: WorkspaceError['reason']): State => {
  if (reason === 'InvalidSettings' || reason === 'InvalidAccount') {
    return failed('Settings')
  }

  return failed(Schema.is(CheckoutFailure)(reason) ? 'Checkout' : 'Unavailable')
}

const rejected = ({ reason }: WorkspaceError): State =>
  reason === 'NotFound' || reason === 'Archived' || reason === 'WorkerThread'
    ? left
    : failureState(reason)

const maxAge = Duration.toMillis('1 hour')
const retryWindow = Duration.toMillis('10 minutes')
const recoveryWindow = Duration.toMillis('30 seconds')
const backoff = Schedule.min([Schedule.exponential('100 millis'), Schedule.spaced('30 seconds')])

const retryStorage = <A, E extends { readonly _tag: string }>(query: Effect.Effect<A, E>) =>
  query.pipe(
    Effect.tapError(({ _tag }) =>
      Effect.logWarning('Could not access room deliveries.', { reason: _tag }),
    ),
    Effect.retry(backoff),
  )

const retryBefore = (deadline: number) =>
  backoff.pipe(
    Schedule.while(({ now }) => now < deadline),
    Schedule.modifyDelay(({ now, duration }) =>
      Effect.succeed(Math.min(deadline - now, Duration.toMillis(duration))),
    ),
  )

const retrySubmission =
  (deadline: number) =>
  <A, R>(attempt: Effect.Effect<A, WorkspaceError, R>) =>
    Effect.retry(attempt, {
      while: ({ reason }) => reason === 'Busy' || reason === 'Unavailable',
      schedule: retryBefore(deadline),
    })

const beforeSubmission = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  store: ThreadStore['Service'],
  row: Pending,
  queued: boolean,
) {
  const { thread, requestedAt } = row

  if (!queued && !(yield* roomDeliveryMember(reader, row))) {
    return left
  }

  if (yield* store.stoppedSince(thread, requestedAt)) {
    return failed('Stopped')
  }

  if ((yield* Clock.currentTimeMillis) - requestedAt > maxAge) {
    return failed('Unavailable')
  }

  const events = yield* latestRunEvents(reader, thread)

  if (queued && projectThreadRun(events).runId !== undefined) {
    return sent
  }

  if (projectPendingQuestion(events)) {
    return question
  }

  const [start] = yield* reader<{ readonly failure: WorkspaceError['reason'] }>`
    SELECT failure FROM thread_starts WHERE id = ${thread} AND failure IS NOT NULL
  `

  return start ? failureState(start.failure) : undefined
})

const makeRoomDelivery = Effect.fnUntraced(function* (database: string) {
  const execution = yield* ThreadExecution
  const creation = yield* ThreadCreation
  const store = yield* ThreadStore
  const reader = yield* SqlClient.SqlClient

  const writer = Context.get(
    yield* Layer.build(threadDatabaseWriter(database)),
    SqlClient.SqlClient,
  )

  const listeners = new Set<Listener>()
  const workers = yield* FiberMap.make<ThreadId>()
  const launch = yield* FiberMap.runtime(workers)()
  const rescan = new Set<ThreadId>()
  const recovering = new Map<ThreadId, ReadonlyArray<Pending>>()

  const receiptOf = (row: Pending) =>
    readInputReceiptEvents(database, row.thread, row.inputId).pipe(
      Effect.map((events) => events.at(-1)?._tag),
    )

  const reconcile = Effect.fnUntraced(function* (row: Pending, error: WorkspaceError) {
    const receipt = yield* retryStorage(receiptOf(row))

    if (receipt === 'InputQueued' || receipt === 'InputAccepted') {
      return sent
    }

    return receipt === 'InputWithdrawn' ? failed('Withdrawn') : rejected(error)
  })

  const submit = Effect.fnUntraced(function* (row: Pending, resumeOnly: boolean = false) {
    const receipt = yield* receiptOf(row).pipe(Effect.mapError(unavailable))

    if (resumeOnly && receipt !== 'InputQueued') {
      return
    }

    if (receipt === 'InputAccepted') {
      return sent
    }

    if (receipt === 'InputWithdrawn') {
      return failed('Withdrawn')
    }

    const queued = receipt === 'InputQueued'

    const state = yield* beforeSubmission(reader, store, row, queued).pipe(
      Effect.mapError(unavailable),
    )

    if (state) {
      return queued ? sent : state
    }

    const { thread, inputId, text, marks, requestedAt } = row

    yield* creation.ensureReady(thread)

    yield* execution.submit({ id: thread, inputId, text, mentions: marks }, undefined, {
      deferred: { room: row.room, requestedAt },
    })

    execution.changes.publish(thread, 'Interactive')

    return sent
  })

  const deliverRow = Effect.fnUntraced(function* (row: Pending) {
    let retrying = false

    const attempt = Effect.gen(function* () {
      if (retrying) {
        const current = yield* nextRoomDelivery(reader, row.thread).pipe(
          Effect.mapError(unavailable),
        )

        if (
          current?.room !== row.room ||
          current.inputId !== row.inputId ||
          current.requestedAt !== row.requestedAt
        ) {
          return
        }
      }

      retrying = true

      return yield* submit(row)
    })

    const state = yield* attempt.pipe(
      Effect.retry({ times: 1, while: ({ reason }) => reason === 'InvalidInput' }),
      retrySubmission(row.requestedAt + retryWindow),
      Effect.catch((error) => reconcile(row, error)),
    )

    if (state && (yield* retryStorage(finishRoomDelivery(writer, row, state)))) {
      for (const listener of listeners) {
        listener(row.room, row.post)
      }
    }
  })

  const resumeQueued = Effect.fnUntraced(function* (rows: ReadonlyArray<Pending>) {
    for (const row of rows) {
      if (yield* submit(row, true)) {
        return
      }
    }
  })

  const drain = Effect.fnUntraced(function* (thread: ThreadId) {
    yield* Effect.yieldNow

    while (true) {
      rescan.delete(thread)

      const queued = recovering.get(thread)

      if (queued) {
        recovering.delete(thread)

        const startedAt = yield* Clock.currentTimeMillis

        yield* resumeQueued(queued).pipe(
          Effect.retry({ times: 1, while: ({ reason }) => reason === 'InvalidInput' }),
          retrySubmission(startedAt + recoveryWindow),
          Effect.catch(({ reason }) =>
            Effect.logWarning('Could not resume queued room input.', { thread, reason }),
          ),
        )
      }

      const row = yield* retryStorage(nextRoomDelivery(reader, thread))

      if (!row) {
        return
      }

      yield* deliverRow(row)
    }
  })

  const wake = (thread: ThreadId) => {
    if (FiberMap.hasUnsafe(workers, thread)) {
      rescan.add(thread)

      return
    }

    launch(thread, drain(thread)).addObserver(() => {
      if (rescan.delete(thread)) {
        wake(thread)
      }
    })
  }

  const deliver = (threads: ReadonlyArray<ThreadId>) =>
    Effect.sync(() => {
      for (const thread of threads) {
        wake(thread)
      }
    })

  yield* Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const queued = yield* retryStorage(queuedRoomDeliveries(reader, now - maxAge))

    for (const [thread, rows] of Map.groupBy(queued.toReversed(), (row) => row.thread)) {
      recovering.set(thread, rows)
    }

    yield* deliver([...recovering.keys()])

    yield* deliver(yield* retryStorage(pendingRoomDeliveries(reader)))
  }).pipe(Effect.forkScoped)

  return {
    deliver,
    subscribe: (listener: Listener) =>
      Effect.acquireRelease(
        Effect.sync(() => listeners.add(listener)),
        () => Effect.sync(() => listeners.delete(listener)),
      ).pipe(Effect.asVoid),
  }
})

export class RoomDelivery extends Context.Service<
  RoomDelivery,
  {
    readonly deliver: (threads: ReadonlyArray<ThreadId>) => Effect.Effect<void>
    readonly subscribe: (listener: Listener) => Effect.Effect<void, never, Scope.Scope>
  }
>()('@harness/server/RoomDelivery') {
  static readonly layer = (database: string) =>
    Layer.effect(RoomDelivery, makeRoomDelivery(database)).pipe(
      Layer.provide([ThreadStore.sqlite(database), threadDatabaseReader(database)]),
    )
}
