import type { RoomPage, RoomPost, RoomPostId } from '@harness/contracts/room'
import { Array as Arr, Equal, Equivalence, Function } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import type { RoomQueries } from '../app-room-queries.ts'
import type { AppModel } from '../app-state.ts'
import { uncertain } from './room-failure.ts'
import { onScreenRoom, roomKey } from './room-panel.ts'
import type { RoomPanel } from './room-panel.ts'
import { mutableDelivery } from './services/RoomWatch.ts'
import type { WatchedRoom } from './services/RoomWatch.ts'

type Page = Extract<WatchedRoom, { _tag: 'Opened' }>

type Older = NonNullable<RoomPanel['older']>

type Resends = RoomPanel['resends']

type Resend = Resends[number]

type Delivery = Pick<NonNullable<Page['olderDeliveries']>[number], 'post' | 'deliveries'>

const indices = Function.memoize(
  (posts: ReadonlyArray<RoomPost>) => new Map(posts.map(({ id }, index) => [id, index])),
)

const findPost = (posts: ReadonlyArray<RoomPost>, id: RoomPostId) =>
  posts[indices(posts).get(id) ?? -1]

const withDeliveries = (held: ReadonlyArray<RoomPost>, updates: ReadonlyArray<Delivery>) => {
  const positions = indices(held)
  let posts: Array<RoomPost> | undefined

  for (const { post, deliveries } of updates) {
    const index = positions.get(post) ?? -1
    const previous = held[index]

    if (previous && previous.deliveries !== deliveries) {
      posts ??= held.slice()

      posts[index] = { ...previous, deliveries }
    }
  }

  return posts
}

const awaitingDelivery = (post: Pick<RoomPost, 'deliveries'>) =>
  post.deliveries?.some(({ state }) => state === 'Sending') === true

const reconciled = Function.memoize(({ olderDeliveries, generation }: Page) =>
  Function.memoize((older: Older) => {
    const cut = generation === older.generation ? 0 : older.posts.findLastIndex(mutableDelivery) + 1

    if (cut > 0 && cut === older.posts.length) {
      return null
    }

    if (cut > 0) {
      older = { ...older, posts: older.posts.slice(cut), status: 'Idle', hasMore: true }
    }

    const posts = olderDeliveries && withDeliveries(older.posts, olderDeliveries)

    return posts ? { ...older, posts, ...(generation !== undefined && { generation }) } : older
  }),
)

export const joinedOlderPosts = (key: string, page: Page, older: RoomPanel['older']) => {
  if (older?.key !== key || older.room !== page.room) {
    return null
  }

  const last = older.posts.at(-1)
  const next = last ? last.sequence + 1 : older.before

  return next === page.posts[0]?.sequence ? reconciled(page)(older) : null
}

const trimmed = Function.memoize((page: Page) =>
  Function.memoize(({ streamStart = 0 }: Older): Page => {
    const offset = streamStart - (page.posts[0]?.sequence ?? 0)

    return offset > 0 && streamStart <= (page.firstPage.posts[0]?.sequence ?? 0)
      ? { ...page, posts: page.posts.slice(offset), hasOlder: true }
      : page
  }),
)

const sameResends = Arr.makeEquivalence(Equivalence.strictEqual<Resend>())

export const resendBaseline = ({ receipt, deliveries }: Resend) => receipt?.before ?? deliveries

const refreshedResend = (
  page: Page,
  attempt: Resend,
  history: Older | null,
  resending: RoomPanel['resending'],
): Resend | undefined => {
  const generation = page.generation ?? 0
  const { key, room, post, error } = attempt

  const fresh =
    generation !== attempt.generation &&
    (findPost(page.firstPage.posts, post) ?? (history && findPost(history.posts, post)))

  if (!fresh) {
    return attempt
  }

  if (error === null && resending !== post) {
    return
  }

  const { deliveries } = fresh

  return deliveries && Equal.equals(deliveries, attempt.deliveries)
    ? { key, room, post, error, generation, deliveries }
    : undefined
}

const retained = (key: string, page: Page, rooms: RoomPanel) => {
  const { older, resends, resending } = rooms

  const stream =
    older?.key === key && older.room === page.room && older.streamStart
      ? trimmed(page)(older)
      : page

  const history = joinedOlderPosts(key, stream, older)
  const recent = withAcceptedPosts(stream, rooms.accepted[key])

  const heldDeliveries = (post: RoomPostId) =>
    (findPost(recent, post) ?? (history && findPost(history.posts, post)))?.deliveries

  const active = Arr.flatMapNullishOr(resends, (saved) => {
    if (saved.key !== key || saved.room !== page.room) {
      return
    }

    const attempt = refreshedResend(page, saved, history, resending)

    if (!attempt) {
      return
    }

    const held = heldDeliveries(attempt.post)

    if (!held) {
      const keep = attempt.error ? !uncertain(attempt.error) : resending === attempt.post

      return keep ? attempt : undefined
    }

    return held === resendBaseline(attempt) ? attempt : undefined
  })

  return { stream, history, active: sameResends(active, resends) ? resends : active }
}

const resetHistory = (key: string, page: Page, start: number): Older => ({
  key,
  room: page.room,
  streamStart: start,
  before: start,
  hasMore: true,
  posts: [],
  status: 'Idle',
  ...(page.generation !== undefined && { generation: page.generation }),
})

export const roomLogSource = (key: string, page: Page, rooms: RoomPanel) => {
  const { stream, history, active } = retained(key, page, rooms)

  const missed = active.filter(({ generation, error, receipt }) => {
    if (generation === (page.generation ?? 0)) {
      return false
    }

    return error ? uncertain(error) : receipt && awaitingDelivery(receipt)
  })

  const start = page.firstPage.posts[0]?.sequence

  if (start && missed.some(({ post }) => findPost(stream.posts, post))) {
    const older = resetHistory(key, page, start)

    return { page: trimmed(page)(older), older, active }
  }

  const prior = stream !== page ? rooms.older?.streamStart : undefined
  const older = missed.length ? null : history

  return { page: stream, older: older ?? (prior ? resetHistory(key, page, prior) : null), active }
}

const overlaid = Function.memoize((resends: Resends) => {
  const updates = resends.flatMap(({ post, receipt, deliveries }) =>
    receipt
      ? [{ post, deliveries: awaitingDelivery(receipt) ? deliveries : receipt.deliveries }]
      : [],
  )

  return Function.memoize((posts: ReadonlyArray<RoomPost>) =>
    updates.length ? (withDeliveries(posts, updates) ?? posts) : posts,
  )
})

const prefixed = Function.memoize((older: ReadonlyArray<RoomPost>) =>
  Function.memoize((recent: ReadonlyArray<RoomPost>) => [...older, ...recent]),
)

export const roomLogPosts = (rooms: RoomPanel, key: string, watched: Page) => {
  const { page, older, active } = roomLogSource(key, watched, rooms)
  const recent = withAcceptedPosts(page, rooms.accepted[key])
  const held = older?.posts.length ? prefixed(older.posts)(recent) : recent

  return { posts: overlaid(active)(held), older }
}

export const savedRoomPost = (
  rooms: RoomPanel,
  { key, post }: { readonly key: string; readonly post: RoomPostId },
  page: Page,
) => findPost(roomLogPosts(rooms, key, page).posts, post)

export const activeRoomResends = (model: AppModel, { room }: RoomQueries) => {
  const { rooms } = model
  const { resends } = rooms

  if (!resends.length) {
    return resends
  }

  const target = onScreenRoom(model)
  const page = AsyncResult.isSuccess(room) ? room.value : undefined

  if (!target || page?._tag !== 'Opened') {
    return []
  }

  return retained(roomKey(target), page, rooms).active
}

type Accepted = RoomPanel['accepted'][string]

const pendingEcho = Function.memoize(({ room, posts, total }: RoomPage) =>
  Function.memoize((accepted: Accepted) => {
    const newer = accepted.filter((post) => post.room === room && post.sequence > total)

    return newer.length === 0
      ? posts
      : [...posts, ...newer.sort((left, right) => left.sequence - right.sequence)]
  }),
)

export const withAcceptedPosts = (page: RoomPage, accepted: Accepted | undefined) =>
  accepted ? pendingEcho(page)(accepted) : page.posts

export type RoomRow = {
  readonly post: RoomPost
  readonly consecutive: boolean
  readonly newDay: boolean
}

const sameAudience = (left: RoomPost, right: RoomPost) =>
  left.mentions.length === right.mentions.length &&
  left.mentions.every((thread) => right.mentions.includes(thread))

const author = ({ author }: RoomPost) => (author._tag === 'User' ? null : author.thread)

export const roomRows = Function.memoize(
  (posts: ReadonlyArray<RoomPost>): ReadonlyArray<RoomRow> => {
    let day: string | undefined

    return posts.map((post, index) => {
      const previous = posts[index - 1]
      const date = new Date(post.at).toDateString()
      const newDay = date !== day

      day = date

      return {
        post,
        newDay,
        consecutive:
          !newDay &&
          previous !== undefined &&
          post.at - previous.at < 300_000 &&
          author(previous) === author(post) &&
          sameAudience(previous, post),
      }
    })
  },
)
