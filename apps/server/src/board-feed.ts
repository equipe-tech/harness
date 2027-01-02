import type { ObjectiveId } from '@harness/contracts/board'
import type { BoardTarget } from '@harness/contracts/board-view'
import type { RoomId, ThreadId } from '@harness/contracts/ids'
import { Clock, Effect, Schedule, Stream } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { ObservedBoard } from './board-channels.ts'
import { boardView } from './board-view.ts'
import { makeInbox, pace } from './thread-changes.ts'
import type { BoardViewChange, ThreadChanges } from './thread-changes.ts'
import { unavailable } from './workspace-unavailable.ts'

type Sql = SqlClient.SqlClient

type Listener = (rooms?: ReadonlySet<RoomId>, departed?: ThreadId) => void

const boardStream = (reader: Sql, listeners: Set<Listener>, request: BoardTarget) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const inbox = yield* makeInbox
      const reads = pace(yield* Clock.Clock, 100_000_000n)
      let stale = false
      let departed = false

      const wake: Listener = (rooms, member) => {
        if (member !== undefined) {
          if (member === request.member) {
            departed = true

            inbox.wake('Interactive')
          }

          return
        }

        if (!rooms || rooms.has(request.room)) {
          stale ||= !rooms

          inbox.wake('Durable')
        }
      }

      yield* Effect.acquireRelease(
        Effect.sync(() => listeners.add(wake)),
        () => Effect.sync(() => listeners.delete(wake)),
      )

      inbox.wake('Durable')

      const read = Effect.gen(function* () {
        reads.mark()

        stale = false

        const frame = yield* reader.withTransaction(boardView(reader, request))

        return stale ? undefined : frame
      })

      const next = Effect.gen(function* () {
        yield* inbox.takeAfter(reads.remaining)

        const frame = departed ? undefined : yield* read

        return departed ? { _tag: 'Off' as const } : frame
      }).pipe(Effect.mapError(unavailable))

      return Stream.fromEffectRepeat(next).pipe(
        Stream.filter((frame) => frame !== undefined),
        Stream.changes,
        Stream.takeUntil((frame) => frame._tag === 'Off'),
      )
    }),
  )

const affectedRooms = (
  observed: ReadonlyMap<RoomId, ObservedBoard>,
  threads: ReadonlySet<ThreadId>,
  objectives: ReadonlySet<ObjectiveId>,
) =>
  Array.from(observed).flatMap(([room, { objective, owners }]) =>
    objectives.has(objective) || !threads.isDisjointFrom(owners) ? [room] : [],
  )

const openedRooms = (
  sql: Sql,
  observed: ReadonlyMap<RoomId, ObservedBoard>,
  objectives: ReadonlySet<ObjectiveId>,
) => {
  const known = new Set(Array.from(observed.values(), ({ objective }) => objective))
  const unknown = objectives.difference(known)

  return unknown.size
    ? Effect.map(
        sql<{ readonly room: RoomId }>`
          SELECT room FROM board_objectives WHERE id IN ${sql.in([...unknown])}
        `,
        (rows) => rows.map(({ room }) => room),
      )
    : Effect.succeed([])
}

export const makeBoardFeed = Effect.fnUntraced(function* <E>(
  reader: Sql,
  changes: ThreadChanges,
  observed: Effect.Effect<ReadonlyMap<RoomId, ObservedBoard>>,
  refresh: (rooms: ReadonlySet<RoomId>) => Effect.Effect<void, E>,
) {
  const listeners = new Set<Listener>()
  const inbox = yield* makeInbox
  const reads = pace(yield* Clock.Clock, 100_000_000n)
  let threads = new Set<ThreadId>()
  let objectives = new Set<ObjectiveId>()
  let edited = new Set<ThreadId>()

  const wake: Listener = (rooms, departed) => {
    for (const listener of listeners) {
      listener(rooms, departed)
    }
  }

  const notify = (change: BoardViewChange) => {
    if (change === 'Retired' || 'room' in change) {
      return
    }

    if ('departed' in change) {
      wake(undefined, change.departed)

      return
    }

    if ('edited' in change) {
      edited.add(change.edited)
    } else if ('objective' in change) {
      objectives.add(change.objective)
    } else {
      threads.add('owner' in change ? change.owner : change.thread)
    }

    inbox.wake('Durable')
  }

  yield* changes.onBoardView(notify)

  const update = Effect.fnUntraced(function* (
    changedThreads: ReadonlySet<ThreadId>,
    changedObjectives: ReadonlySet<ObjectiveId>,
    editedThreads: ReadonlySet<ThreadId>,
  ) {
    const current = yield* observed

    wake(
      new Set(
        Array.from(current).flatMap(([room, { origin }]) =>
          editedThreads.has(origin) ? [room] : [],
        ),
      ),
    )

    const rooms = new Set([
      ...affectedRooms(current, changedThreads, changedObjectives),
      ...(yield* openedRooms(reader, current, changedObjectives)),
    ])

    if (rooms.size) {
      wake(rooms)

      yield* refresh(rooms)
    }
  })

  yield* Effect.gen(function* () {
    yield* inbox.takeAfter(reads.remaining)

    reads.mark()

    const pending = update(threads, objectives, edited)

    threads = new Set()

    objectives = new Set()

    edited = new Set()

    yield* pending.pipe(
      Effect.retry(
        Schedule.min([Schedule.exponential('200 millis'), Schedule.spaced('30 seconds')]),
      ),
    )
  }).pipe(Effect.forever, Effect.forkScoped)

  return { watch: (target: BoardTarget) => boardStream(reader, listeners, target), wake }
})
