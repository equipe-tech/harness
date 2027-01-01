import { releaseThreadWaits, savedWaits } from '@harness/agent-loop/background-waits'
import type { SavedWait } from '@harness/agent-loop/background-waits'
import { coordinationCheck } from '@harness/agent-loop/coordination-append'
import { eventWriter } from '@harness/agent-loop/event-writer'
import { decidingRunSucceeded } from '@harness/agent-loop/outcome-wakes'
import {
  serverDatabase,
  threadDatabaseReader,
  threadDatabaseWriter,
  WriterOperation,
} from '@harness/agent-loop/thread-database'
import { submittedInput } from '@harness/agent-loop/thread-projections'
import { followRequest } from '@harness/agent-loop/thread-requests'
import { ThreadStore, ThreadStoreError } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { RoomId } from '@harness/contracts/room'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { SubmitThreadInput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { isWorker } from '@harness/thread-runtime/thread-runtime'
import type { SavedThread, ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import type { CommandSessions } from '@harness/tools/command-sessions'
import { Array as Arr, Data, Effect, Filter, Option, Queue, Schedule } from 'effect'
import { SqlClient } from 'effect/sql'

import { completionBatch } from './completion-batch.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { ThreadLookup } from './thread-lookup.ts'

type Commands = CommandSessions['Service']['background']

const partitionClosures = (
  { batch, released, inputId }: ReturnType<typeof completionBatch>,
  waits: ReadonlyArray<SavedWait>,
) => {
  if (!released.length) {
    return [[], batch] as const
  }

  if (!inputId) {
    return [batch, []] as const
  }

  const watches = new Set(
    waits.flatMap(({ watch, id }) => (watch && released.includes(id) ? [id] : [])),
  )

  return Arr.partition(
    batch,
    Filter.fromPredicate(
      (event) => event._tag === 'CommandSessionClosed' && watches.has(event.sessionId),
    ),
  )
}

class RoomWatchChanged extends Data.TaggedError('RoomWatchChanged') {}

const appendBatch = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  id: ThreadId,
  batch: ReadonlyArray<ThreadEventData>,
) {
  if (batch.length === 0) {
    return
  }

  const receipt = batch.find((event) => event._tag === 'InputQueued')
  const roomWatch = receipt?.background?.find((report) => report.watch?.room)?.id
  const guard = roomWatch === undefined ? undefined : { threadId: id, roomWatch }

  if (!(yield* store.appendBatch(id, batch, undefined, guard)).length) {
    return yield* new RoomWatchChanged()
  }
})

type Delivery = {
  readonly teamPlanning?: boolean
  readonly roomReleased?: (room: RoomId) => void
  readonly stored: ThreadLookup
  readonly authority: ThreadAuthority
  readonly owned: (id: ThreadId) => boolean
  readonly submit: (request: SubmitThreadInput) => Effect.Effect<unknown, WorkspaceError>
  readonly withdraw: (id: ThreadId, inputId: InputId) => Effect.Effect<void, WorkspaceError>
  readonly changes: ThreadChanges
}

const refreshRooms = ({ roomReleased }: Delivery, waits: ReadonlyArray<SavedWait>) => {
  for (const { watch } of waits) {
    if (watch?.target.kind === 'room') {
      roomReleased?.(watch.target.room)
    }
  }
}

export const makeBackgroundCompletions = (
  database: string,
  commands: Commands,
  delivery: Delivery,
) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<ThreadId>()
    const { changes } = delivery
    const resident = yield* serverDatabase(database)
    const pending = commands.exits
    const queued = new Set<ThreadId>()
    const delivering = new Set<ThreadId>()
    const recovering = new Set<ThreadId>()
    const unsettled = (id: ThreadId) => pending.has(id) || recovering.has(id)

    const access = Effect.provide([ThreadStore.sqlite(database), threadDatabaseWriter(database)])

    const wake = (id: ThreadId) => {
      if (unsettled(id) && !queued.has(id) && !delivery.owned(id)) {
        queued.add(id)

        if (!delivering.has(id)) {
          Queue.offerUnsafe(queue, id)
        }
      }
    }

    const detach = commands.trackExits(wake)

    yield* Effect.addFinalizer(() => Effect.sync(detach))

    const readWaits = (id: ThreadId) =>
      Effect.flatMap(SqlClient.SqlClient, (sql) => savedWaits(sql, 'Delivery').read(id)).pipe(
        Effect.provide(threadDatabaseReader(database)),
      )

    const changed = (thread: ThreadId) => {
      changes.recheckBoard({ thread })

      changes.publish(thread, 'Durable')
    }

    const release = Effect.fnUntraced(
      function* (
        sql: SqlClient.SqlClient,
        thread: ThreadId,
        waits: ReadonlyArray<SavedWait>,
        released: ReadonlyArray<number>,
        closures: ReadonlyArray<ThreadEventData>,
      ) {
        yield* savedWaits(sql).release(thread, released)

        const write = eventWriter(sql)

        for (const closure of closures) {
          yield* write(thread, closure).pipe(
            Effect.mapError((cause) => new ThreadStoreError({ operation: 'append', cause })),
          )
        }

        yield* sql.afterCommit(
          Effect.sync(() => {
            if (closures.length > 0) {
              resident?.notifyHistory(thread)
            }

            refreshRooms(
              delivery,
              waits.filter(({ id }) => released.includes(id)),
            )
          }),
        )

        yield* sql.afterCommit(Effect.sync(() => changed(thread)))
      },
      (effect, sql) =>
        sql.withTransaction(effect).pipe(Effect.provideService(WriterOperation, 'SQL')),
    )

    const saveInvitation = Effect.fnUntraced(function* (
      store: ThreadStore['Service'],
      sql: SqlClient.SqlClient,
      id: ThreadId,
      events: ReadonlyArray<ThreadEvent>,
      receipt: Extract<ThreadEventData, { _tag: 'InputQueued' }>,
      batch: ReadonlyArray<ThreadEventData>,
      waits: ReadonlyArray<SavedWait>,
    ) {
      const { origin, inputId, background } = receipt

      if (!origin?.invitation || !background) {
        return false
      }

      const guard = {
        coordination: {
          source: origin.thread,
          target: id,
          invitation: {
            target: id,
            objective: origin.invitation,
            request: origin.request,
            inputId,
          },
        },
      }

      if (delivery.teamPlanning && followRequest(origin.request, events)._tag === 'Held') {
        if (batch.length > 0) {
          if ((yield* store.appendBatch(id, batch, undefined, guard)).length) {
            return true
          }
        } else {
          const check = coordinationCheck(guard)

          if ((yield* sql.unsafe(check.query, check.params)).length) {
            return true
          }
        }
      }

      if (batch.length > 0) {
        yield* release(
          sql,
          id,
          waits,
          background.map(({ id }) => id),
          batch.slice(0, -1),
        )
      } else {
        yield* store.append(id, { _tag: 'InputWithdrawn', inputId })

        changed(id)
      }

      return 'Discarded' as const
    })

    const saveReports = Effect.fnUntraced(function* (
      store: ThreadStore['Service'],
      sql: SqlClient.SqlClient,
      id: ThreadId,
      events: ReadonlyArray<ThreadEvent>,
      batch: ReadonlyArray<ThreadEventData>,
      waits: ReadonlyArray<SavedWait>,
      inputId: InputId | undefined,
    ) {
      const receipt =
        batch.find((event) => event._tag === 'InputQueued') ??
        (inputId && submittedInput(events, inputId))

      const invited =
        receipt?._tag === 'InputQueued' &&
        (yield* saveInvitation(store, sql, id, events, receipt, batch, waits))

      if (!invited) {
        yield* appendBatch(store, id, batch).pipe(
          Effect.tapErrorTag('RoomWatchChanged', () =>
            Effect.sync(() => {
              changes.publish(id, 'Durable')

              refreshRooms(delivery, waits)
            }),
          ),
        )
      }

      if (batch.length > 0 && invited !== 'Discarded') {
        changed(id)
      }

      return invited
    }, Effect.uninterruptible)

    const saveBatch = Effect.fnUntraced(function* (
      id: ThreadId,
      thread: Pick<SavedThread, 'coordinator' | 'sideChat'>,
    ) {
      const store = yield* ThreadStore
      const sql = yield* SqlClient.SqlClient
      const events = yield* store.read(id)

      if (delivery.owned(id)) {
        recovering.add(id)

        return undefined
      }

      const exits = pending.get(id) ?? new Map<number, never>()
      const waits = yield* readWaits(id)

      const mayContinue =
        waits.length > 0 || Array.from(exits.keys()).some((key) => commands.pending(id, key))

      const result = completionBatch({
        id,
        commands,
        exits,
        waits,
        events,
        resumable: !isWorker(thread),
        continues: mayContinue && (yield* decidingRunSucceeded(sql, id)),
      })

      const { done, released, inputId, held } = result
      const [closures, reports] = partitionClosures(result, waits)

      if (released.length > 0) {
        yield* release(sql, id, waits, released, closures)
      }

      const invited = yield* saveReports(store, sql, id, events, reports, waits, inputId)

      commands.delivered(id, done)

      if (held) {
        recovering.add(id)

        if (invited === 'Discarded') {
          wake(id)
        }
      }

      return invited ? undefined : inputId
    }, access)

    const settle = Effect.fnUntraced(function* (id: ThreadId) {
      const thread = yield* delivery.stored(id)

      if (Option.isSome(thread) && thread.value.archivedAt === null) {
        return yield* saveBatch(id, thread.value).pipe(
          Effect.retry({ times: 1, while: (error) => error._tag === 'RoomWatchChanged' }),
        )
      }

      yield* releaseThreadWaits(yield* SqlClient.SqlClient, [id])

      commands.delivered(id, Array.from(pending.get(id)?.keys() ?? []))

      return undefined
    }, access)

    const commit = (id: ThreadId) =>
      Effect.suspend(() => {
        recovering.delete(id)

        return settle(id)
      }).pipe(Effect.onError(() => Effect.sync(() => recovering.add(id))))

    const backoff = Schedule.min([
      Schedule.exponential('100 millis'),
      Schedule.spaced('30 seconds'),
    ])

    const retryBusy = <A>(work: Effect.Effect<A, WorkspaceError>) =>
      Effect.retry(work, {
        while: ({ reason }) => reason === 'Busy' || reason === 'Unavailable',
        schedule: backoff,
      })

    const deliver = Effect.fnUntraced(function* (id: ThreadId) {
      queued.delete(id)

      if (delivery.owned(id) || !unsettled(id)) {
        return
      }

      const inputId = yield* delivery.authority.withOwnership(id, () => commit(id))

      if (inputId !== undefined) {
        yield* delivery.submit({ id, inputId, text: '', continuation: true }).pipe(
          retryBusy,
          Effect.catch(({ reason }) =>
            Effect.logWarning('Background follow-up was not accepted.', { id, reason }).pipe(
              Effect.andThen(delivery.withdraw(id, inputId).pipe(retryBusy)),
            ),
          ),
          Effect.catch(({ reason }) =>
            Effect.logWarning('Could not withdraw a background follow-up.', { id, reason }),
          ),
        )
      }
    })

    yield* Effect.gen(function* () {
      const id = yield* Queue.take(queue)

      delivering.add(id)

      yield* deliver(id).pipe(
        Effect.tapError((error) =>
          Effect.logWarning('Could not deliver a background command result.', {
            id,
            reason: error._tag,
          }),
        ),
        Effect.retry(backoff),
        Effect.ensuring(
          Effect.sync(() => {
            delivering.delete(id)

            if (queued.delete(id)) {
              wake(id)
            }
          }),
        ),
        Effect.forkScoped,
      )
    }).pipe(Effect.forever, Effect.forkScoped({ startImmediately: true }))

    const recover = (id: ThreadId) => {
      recovering.add(id)

      wake(id)
    }

    const recoverSaved = Effect.gen(function* () {
      yield* ThreadStore

      for (const { id } of yield* savedWaits(yield* SqlClient.SqlClient).threads) {
        recover(id)
      }
    })

    yield* recoverSaved.pipe(
      access,
      Effect.tapError((error) =>
        Effect.logWarning('Could not read the saved background waits.', { reason: error._tag }),
      ),
      Effect.retry(backoff),
      Effect.forkScoped,
    )

    return { wake, recover }
  })
