import type { RoomPage, RoomPost } from '@harness/contracts/room'
import { Function } from 'effect'

import type { RoomPanel } from './room-panel.ts'

export const joinedOlderPosts = (key: string, page: RoomPage, older: RoomPanel['older']) => {
  if (older?.key !== key) {
    return null
  }

  const last = older.posts.at(-1)
  const next = last ? last.sequence + 1 : older.before

  return next === page.posts[0]?.sequence ? older : null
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
