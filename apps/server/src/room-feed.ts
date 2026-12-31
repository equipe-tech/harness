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

const loadPending = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  room: RoomId,
  sending: Set<RoomPostId>,
) {
  const pending = yield* reader<{ readonly id: RoomPostId }>`
    SELECT p.id FROM (
      SELECT DISTINCT sequence FROM room_deliveries INDEXED BY room_deliveries_pending_room
      WHERE room = ${room} AND state = 'Sending' LIMIT ${roomLimits.page + 1}
    ) d CROSS JOIN room_posts p ON p.room = ${room} AND p.sequence = d.sequence
  `

  sending.clear()

  for (const { id } of pending) {
    sending.add(id)
  }
})

const updates = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  current: Log,
  previous: Log | null,
  pending: ReadonlySet<RoomPostId>,
  known: KnownDeliveries,
  sending: Set<RoomPostId>,
): Effect.fn.Return<ReadonlyArray<RoomFrame>, Effect.Error<ReturnType<typeof roomPage>>> {
  if (!current) {
    sending.clear()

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

    yield* loadPending(reader, current.room, sending)

    return [{ _tag: 'Opened', settings, ...page }]
  }

  const frames = yield* posted(reader, current, added)

  if (!Equal.equals(settingsOf(previous), settings)) {
    frames.push({ _tag: 'Changed', settings })
  }

  return [...frames, ...(yield* deliveryChanges(reader, previous, pending, known))]
})

const remember = (known: KnownDeliveries, sending: Set<RoomPostId>, frame: RoomFrame) => {
  const track = (id: RoomPostId, deliveries: NonNullable<RoomPost['deliveries']>) => {
    known.set(id, deliveries)

    if (sending.size > roomLimits.page) {
      return
    }

    if (deliveries.some(({ state }) => state === 'Sending')) {
      sending.add(id)
    } else {
      sending.delete(id)
    }
  }

  if (frame._tag === 'Opened' || frame._tag === 'Off') {
    known.clear()
  }

  if (frame._tag === 'Delivered') {
    track(frame.post, frame.deliveries)
  }

  if (frame._tag === 'Posted' || frame._tag === 'Opened') {
    for (const { id, deliveries } of frame.posts) {
      if (deliveries?.length) {
        track(id, deliveries)
      }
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
    const sending = new Set<RoomPostId>()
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
        for (const id of sending) {
          dirty.add(id)
        }
      }

      reads.mark()

      reading = true

      const pending = dirty

      dirty = new Set()

      const { current, frames } = yield* reader.withTransaction(
        Effect.gen(function* () {
          const current = yield* readableRoom(reader, target)
          const frames = yield* updates(reader, current, previous, pending, known, sending)

          return { current, frames }
        }),
      )

      previous = current

      reading = false

      for (const frame of frames) {
        remember(known, sending, frame)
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
