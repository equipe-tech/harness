import { activeWatchLimit, savedWatches } from '@harness/agent-loop/background-waits'
import type { PendingWatch } from '@harness/agent-loop/background-waits'
import { agentRoom } from '@harness/agent-loop/room-posts'
import { recheckRoom } from '@harness/agent-loop/room-wakes'
import { writtenByUser } from '@harness/agent-loop/run-authority'
import { threadDatabaseReader, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { roomWaitName } from '@harness/contracts/room'
import type { RoomId } from '@harness/contracts/room'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { StartWatch } from '@harness/tools/watch-tool'
import { Effect, FiberSet, Latch, Schedule, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'

import type { WatchHost } from './thread-watches.ts'

type Start = Extract<StartWatch, { kind: 'room' }>

type Registration = Pick<PendingWatch, 'threadId' | 'cwd' | 'id'> & {
  readonly runId: RunId
  readonly startedAt: number
  readonly deadline: number
}

const register = Effect.fnUntraced(
  function* (
    sql: SqlClient.SqlClient,
    { kind, until }: Start,
    { id, threadId, runId, cwd, startedAt, deadline }: Registration,
  ) {
    const [existing] = yield* sql<{ readonly id: number }>`
    SELECT id FROM background_waits WHERE thread_id = ${threadId} AND input_id IS NULL
      AND json_extract(watch, '$.target.kind') = 'room'
  `

    if (existing) {
      return yield* new ToolFailure({
        message: `Room watch #${existing.id} stays active after your turn. Cancel it before starting another.`,
      })
    }

    const { room, name } = yield* agentRoom(sql, threadId)

    const watch: PendingWatch = {
      id,
      threadId,
      cwd,
      name: roomWaitName(name),
      watch: { startedAt, deadline, target: { kind, until, room } },
    }

    if (!(yield* savedWatches(sql).save({ ...watch, runId }))) {
      return yield* new ToolFailure({
        message: `This thread already has ${activeWatchLimit} active watches.`,
      })
    }

    return watch
  },
  (effect, sql) => sql.withTransaction(effect),
)

const refused = (error: Effect.Error<ReturnType<typeof register>>) => {
  if (error._tag === 'ToolFailure') {
    return error
  }

  return new ToolFailure({
    message:
      error._tag === 'SqlError'
        ? 'Could not save the watch.'
        : 'A room watch needs membership in a room and collaboration between threads turned on.',
  })
}

type Listener = (room: RoomId) => void

type Watches = {
  readonly active: ReadonlyMap<number, PendingWatch>
  readonly follow: (watches: ReadonlyArray<PendingWatch>) => Effect.Effect<void>
  readonly discard: (thread: ThreadId, id: number) => Effect.Effect<void>
}

const roomOf = ({ watch: { target } }: PendingWatch) =>
  target.kind === 'room' ? target.room : undefined

const retryDelay = '30 seconds'

const refreshFailed = (error: unknown) =>
  Effect.logWarning('Could not refresh room watches.', { error })

const retry = <E>(effect: Effect.Effect<void, E>) =>
  effect.pipe(Effect.tapError(refreshFailed), Effect.retry(Schedule.spaced(retryDelay)))

export const makeRoomListening = Effect.fnUntraced(function* (
  database: string,
  host: WatchHost,
  { active, follow, discard }: Watches,
) {
  const lock = yield* Semaphore.make(1)
  const fork = yield* FiberSet.makeRuntime()
  const listeners = new Set<Listener>()

  const changed = (room: RoomId) => {
    for (const listener of listeners) {
      listener(room)
    }
  }

  const start = (request: Start, registration: Registration) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => register(sql, request, registration)).pipe(
      Effect.provide(threadDatabaseWriter(database)),
      Effect.mapError(refused),
      Effect.tap((watch) => follow([watch])),
      Semaphore.withPermit(lock),
      Effect.uninterruptible,
    )

  const pending = (room?: RoomId) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => savedWatches(sql).rooms(room)).pipe(
      Effect.provide(threadDatabaseReader(database)),
    )

  const synchronize = (room?: RoomId) =>
    lock.withPermit(
      Effect.gen(function* () {
        const rows = yield* pending(room)
        const ids = new Set(rows.map(({ id }) => id))

        for (const watch of active.values()) {
          const target = roomOf(watch)

          if (target && (!room || target === room) && !ids.has(watch.id)) {
            yield* discard(watch.threadId, watch.id)
          }
        }

        yield* follow(rows.filter(({ id, name }) => active.get(id)?.name !== name))

        return rows
      }),
    )

  const recover = (met: ReadonlyArray<ThreadId>) => {
    for (const thread of met) {
      host.changed(thread)

      host.settled(thread)
    }
  }

  const check = Effect.fnUntraced(function* (room: RoomId) {
    const rows = yield* synchronize(room)

    if (rows.length > 0) {
      const { met } = yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
        recheckRoom(sql, room),
      ).pipe(Effect.provide(threadDatabaseWriter(database)))

      recover(met)

      if (met.length > 0) {
        yield* synchronize(room)

        return true
      }
    }

    return false
  })

  const checking = new Map<RoomId, Latch.Latch>()

  const attempt = (room: RoomId) =>
    Effect.result(check(room)).pipe(
      Effect.catchDefect((defect) => Effect.succeed({ _tag: 'Defect', defect } as const)),
    )

  const drain = Effect.fnUntraced(function* (room: RoomId, signal: Latch.Latch, notify: boolean) {
    let announce = notify

    while (true) {
      signal.closeUnsafe()

      const result = yield* attempt(room)

      if (announce || (result._tag === 'Success' && result.success)) {
        changed(room)
      }

      announce = false

      if (result._tag === 'Failure') {
        yield* refreshFailed(result.failure)

        yield* signal.await.pipe(Effect.timeoutOption(retryDelay))

        continue
      }

      if (result._tag === 'Defect') {
        yield* refreshFailed(result.defect)
      }

      if (!signal.isOpen()) {
        checking.delete(room)

        return result._tag === 'Defect' ? yield* Effect.die(result.defect) : undefined
      }
    }
  })

  const queueCheck = (room: RoomId, notify = true): void => {
    const existing = checking.get(room)

    if (existing) {
      existing.openUnsafe()

      if (notify) {
        changed(room)
      }

      return
    }

    const signal = Latch.makeUnsafe()

    checking.set(room, signal)

    fork(
      drain(room, signal, notify).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (checking.get(room) === signal) {
              checking.delete(room)
            }
          }),
        ),
      ),
    )
  }

  const refresh = Effect.gen(function* () {
    const rooms = new Set((yield* synchronize()).map(roomOf))

    for (const room of rooms) {
      if (room) {
        queueCheck(room, false)
      }
    }
  })

  const saved = (room: RoomId, met: ReadonlyArray<ThreadId>) => {
    if (met.length > 0) {
      recover(met)

      changed(room)

      fork(retry(Effect.asVoid(synchronize(room))))
    }
  }

  const reset = (thread: ThreadId, input?: InputId) =>
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) =>
        sql<{ readonly room: RoomId }>`
          SELECT room FROM room_members WHERE thread_id = ${thread}
          AND ${
            input === undefined
              ? sql`1`
              : sql`NOT EXISTS (
            SELECT 1 FROM room_deliveries WHERE thread_id = ${thread} AND input_id = ${input}
          )`
          }
        `,
    ).pipe(
      Effect.provide(threadDatabaseReader(database)),
      Effect.tap(([member]) =>
        Effect.sync(() => {
          if (member) {
            queueCheck(member.room)
          }
        }),
      ),
      Effect.asVoid,
    )

  const observe = (thread: ThreadId, event: ThreadEvent) => {
    if (event._tag === 'RoomPostsRead') {
      queueCheck(event.room)
    } else if (event._tag === 'QuestionAnswered' && event.teamQuestionSequence === undefined) {
      fork(retry(reset(thread)))
    } else if (event._tag === 'InputQueued' && writtenByUser(event)) {
      fork(retry(reset(thread, event.inputId)))
    }
  }

  return {
    start,
    saved,
    observe,
    refresh,
    released: (room?: RoomId) => (room === undefined ? fork(retry(refresh)) : queueCheck(room)),
    subscribe: (listener: Listener) =>
      Effect.acquireRelease(
        Effect.sync(() => listeners.add(listener)),
        () => Effect.sync(() => listeners.delete(listener)),
      ),
  }
})
