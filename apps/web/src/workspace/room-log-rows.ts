import type { RoomPage, RoomPost, RoomPostId } from '@harness/contracts/room'
import { Equal, Function } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import type { RoomQueries } from '../app-room-queries.ts'
import type { AppModel } from '../app-state.ts'
import { onScreenRoom, roomKey } from './room-panel.ts'
import type { RoomPanel } from './room-panel.ts'
import { awaitingDelivery } from './services/RoomWatch.ts'
import type { WatchedRoom } from './services/RoomWatch.ts'

type Page = Extract<WatchedRoom, { _tag: 'Opened' }>

type Older = NonNullable<RoomPanel['older']>

const indices = Function.memoize(
  (posts: ReadonlyArray<RoomPost>) => new Map(posts.map(({ id }, index) => [id, index])),
)

const findPost = (posts: ReadonlyArray<RoomPost>, id: RoomPostId) =>
  posts[indices(posts).get(id) ?? -1]

const withDeliveries = (
  held: ReadonlyArray<RoomPost>,
  updates: NonNullable<Page['olderDeliveries']>,
) => {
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

const reconciled = Function.memoize(({ olderDeliveries, generation }: Page) =>
  Function.memoize((older: Older) => {
    if (generation !== older.generation && older.posts.some(awaitingDelivery)) {
      return null
    }

    const posts = olderDeliveries && withDeliveries(older.posts, olderDeliveries)

    return posts ? { ...older, posts, ...(generation !== undefined && { generation }) } : older
  }),
)

export const joinedOlderPosts = (key: string, page: Page, older: RoomPanel['older']) => {
  if (older?.key !== key) {
    return null
  }

  const last = older.posts.at(-1)
  const next = last ? last.sequence + 1 : older.before

  return next === page.posts[0]?.sequence ? reconciled(page)(older) : null
}

export const savedRoomPost = (
  { older, accepted }: RoomPanel,
  { key, post }: { readonly key: string; readonly post: RoomPostId },
  page: Page,
) => {
  const history = joinedOlderPosts(key, page, older)

  return (
    findPost(page.posts, post) ??
    (history && findPost(history.posts, post)) ??
    accepted[key]?.find((item) => item.sequence > page.total && item.id === post)
  )
}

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

  const key = roomKey(target)

  const current = resends.filter(
    (attempt) =>
      attempt.key === key &&
      Equal.equals(savedRoomPost(rooms, attempt, page)?.deliveries, attempt.deliveries),
  )

  return current.length === resends.length ? resends : current
}

const pendingEcho = Function.memoize(({ posts, total }: RoomPage) =>
  Function.memoize((accepted: ReadonlyArray<RoomPost>) => {
    const newer = accepted.filter((post) => post.sequence > total)

    return newer.length === 0
      ? posts
      : [...posts, ...newer.sort((left, right) => left.sequence - right.sequence)]
  }),
)

export const withAcceptedPosts = (page: RoomPage, accepted: ReadonlyArray<RoomPost> | undefined) =>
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
