import { roomInfo, roomPage, roomPost } from '@harness/agent-loop/room-posts'
import { roomBudget } from '@harness/agent-loop/room-wakes'
import { roomLimits } from '@harness/contracts/room'
import type { RoomFrame, RoomId, RoomPost, RoomPostId, RoomSummary } from '@harness/contracts/room'
import { Array as Arr, Clock, Effect, Equal, Stream } from 'effect'
import type { SqlClient } from 'effect/sql'

import { makeInbox, pace } from './thread-changes.ts'
import { unavailable } from './workspace-unavailable.ts'

type Log = Effect.Success<ReturnType<typeof readableRoom>>

type Listener = (room?: RoomId, post?: RoomPostId) => void

type KnownDeliveries = Map<RoomPostId, NonNullable<RoomPost['deliveries']>>

export const readableRoom = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  target: RoomSummary,
) {
  const log = yield* roomInfo(reader, target)

  return !log || log.removed ? undefined : { ...log, budget: yield* roomBudget(reader, log.room) }
})

const deliveryChanges = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  previous: NonNullable<Log>,
  pending: ReadonlySet<RoomPostId>,
  known: KnownDeliveries,
) {
  const frames: Array<RoomFrame> = []

  for (const id of pending) {
    const saved = yield* roomPost(reader, id)

    if (saved?.room !== previous.room || saved.post.sequence > previous.total) {
      continue
    }

    const { deliveries } = saved.post

    if (deliveries && !Equal.equals(known.get(id), deliveries)) {
      frames.push({ _tag: 'Delivered', post: id, deliveries })
    }
  }

  return frames
})

const posted = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  current: NonNullable<Log>,
  added: number,
) {
  const frames: Array<RoomFrame> = []

  if (added > 0) {
    const { posts, total } = yield* roomPage(reader, current, { limit: added })

    if (Arr.isReadonlyArrayNonEmpty(posts)) {
      frames.push({ _tag: 'Posted', posts, total })
    }
  }

  return frames
})

const settingsOf = ({ collaboration, budget }: NonNullable<Log>) => ({ collaboration, budget })

const updates = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  current: Log,
  previous: Log | null,
  pending: ReadonlySet<RoomPostId>,
  known: KnownDeliveries,
): Effect.fn.Return<ReadonlyArray<RoomFrame>, Effect.Error<ReturnType<typeof roomPage>>> {
  if (!current) {
    return previous === undefined ? [] : [{ _tag: 'Off' }]
  }

  const settings = settingsOf(current)
  const added = current.total - (previous?.total ?? 0)

  if (
    previous?.room !== current.room ||
    added > roomLimits.page ||
    pending.size > roomLimits.page
  ) {
    const page = yield* roomPage(reader, current, { limit: roomLimits.page })

    return [{ _tag: 'Opened', settings, ...page }]
  }

  const frames = yield* posted(reader, current, added)

  if (!Equal.equals(settingsOf(previous), settings)) {
    frames.push({ _tag: 'Changed', settings })
  }

  return [...frames, ...(yield* deliveryChanges(reader, previous, pending, known))]
})

const remember = (known: KnownDeliveries, frame: RoomFrame) => {
  if (frame._tag === 'Opened' || frame._tag === 'Off') {
    known.clear()
  }

  if (frame._tag === 'Delivered') {
    known.set(frame.post, frame.deliveries)
  }

  if (frame._tag === 'Posted' || frame._tag === 'Opened') {
    for (const { id, deliveries } of frame.posts) {
      if (deliveries?.length) {
        known.set(id, deliveries)
      }
    }
  }
}

const recheckPending = (known: KnownDeliveries, pending: Set<RoomPostId>) => {
  for (const [post, deliveries] of known) {
    if (deliveries.some(({ state }) => state === 'Sending')) {
      pending.add(post)
    }
  }
}

export const makeRoomFeed = (reader: SqlClient.SqlClient) => {
  const listeners = new Set<Listener>()

  const wake: Listener = (room, post) => {
    for (const listener of listeners) {
      listener(room, post)
    }
  }

  const subscribe = Effect.fnUntraced(function* (target: RoomSummary) {
    const inbox = yield* makeInbox
    const reads = pace(yield* Clock.Clock, 100_000_000n)
    const take = inbox.takeAfter(reads.remaining)
    const known: KnownDeliveries = new Map()
    let previous: Log | null = null
    let dirty = new Set<RoomPostId>()
    let reading = false

    const notify: Listener = (room, post) => {
      if (!reading && room && previous?.room !== room) {
        return
      }

      if (post && dirty.size <= roomLimits.page) {
        dirty.add(post)
      }

      inbox.wake(room ? 'Durable' : 'Recheck')
    }

    yield* Effect.acquireRelease(
      Effect.sync(() => listeners.add(notify)),
      () => Effect.sync(() => listeners.delete(notify)),
    )

    const next = Effect.gen(function* () {
      if (previous !== null && (yield* take).has('Recheck')) {
        recheckPending(known, dirty)
      }

      reads.mark()

      reading = true

      const pending = dirty

      dirty = new Set()

      const { current, frames } = yield* reader.withTransaction(
        Effect.gen(function* () {
          const current = yield* readableRoom(reader, target)
          const frames = yield* updates(reader, current, previous, pending, known)

          return { current, frames }
        }),
      )

      previous = current

      reading = false

      for (const frame of frames) {
        remember(known, frame)
      }

      for (const id of known.keys()) {
        if (known.size <= roomLimits.page) {
          break
        }

        known.delete(id)
      }

      return frames
    }).pipe(Effect.mapError(unavailable))

    return Stream.fromEffectRepeat(next).pipe(Stream.flattenIterable)
  })

  return { watch: (target: RoomSummary) => Stream.unwrap(subscribe(target)), wake }
}
