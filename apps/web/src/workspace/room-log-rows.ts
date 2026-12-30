import type { RoomPage, RoomPost } from '@harness/contracts/room'
import { Function } from 'effect'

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

export const roomRows = (_posts: ReadonlyArray<RoomPost>): ReadonlyArray<RoomRow> => []
