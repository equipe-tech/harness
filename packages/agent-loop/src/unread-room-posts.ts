import type { ThreadId } from '@harness/contracts/ids'
import { roomLimits } from '@harness/contracts/room'
import type { RoomId } from '@harness/contracts/room'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Array as Arr, Effect, Predicate } from 'effect'
import type { SqlClient } from 'effect/sql'

import { coordinationAccessSql, coordinationBindings } from './coordination-append.ts'

type Sql = SqlClient.SqlClient

export type RoomGuard = {
  readonly thread: ThreadId
  readonly room: RoomId
  readonly through: number
  readonly unread: number
}

export const roomGuardSql = `
  SELECT 1 FROM room_members
  WHERE room = ?1 AND thread_id = ?2 AND ?4 = (
    SELECT COUNT(*) FROM room_unread WHERE thread_id = ?2 AND room = ?1 AND sequence <= ?3
  ) AND EXISTS (${coordinationAccessSql})
`

export const roomGuardBindings = ({ room, thread, through, unread }: RoomGuard) => [
  room,
  thread,
  through,
  unread,
  ...coordinationBindings({ coordination: { source: thread } }),
]

type ReadPost = Extract<ThreadEventData, { _tag: 'RoomPostsRead' }>['posts'][number]

export type UnreadRoomPosts = Omit<RoomGuard, 'thread'> & {
  readonly posts: Arr.NonEmptyReadonlyArray<ReadPost>
}

type UnreadRow = Omit<ReadPost, 'mentioned'> & {
  readonly mentioned: number
  readonly room: RoomId
  readonly unread: number
}

export const unreadRoomPosts = (sql: Sql, thread: ThreadId) =>
  sql<UnreadRow>`
    WITH newest AS (
      SELECT room, sequence, mentioned FROM room_unread
      WHERE thread_id = ${thread} ORDER BY room DESC, sequence DESC LIMIT ${roomLimits.postsPerRead}
    )
    SELECT u.room, u.sequence, u.mentioned, p.author, p.text, p.posted_at AS postedAt,
      (SELECT COUNT(*) FROM room_unread WHERE thread_id = ${thread}) AS unread
    FROM newest u JOIN room_posts p USING (room, sequence)
    ORDER BY u.sequence DESC
  `.pipe(
    Effect.map((rows): UnreadRoomPosts | undefined => {
      const posts = rows
        .toReversed()
        .map(({ sequence, author, text, postedAt, mentioned }): ReadPost => ({
          sequence,
          author,
          text,
          postedAt,
          ...(mentioned && { mentioned: true }),
        }))

      const newest = rows[0]

      return newest && Arr.isArrayNonEmpty(posts)
        ? { room: newest.room, through: newest.sequence, unread: newest.unread, posts }
        : undefined
    }),
    Effect.catchIf(
      ({ reason: { cause } }) =>
        Predicate.hasProperty(cause, 'message') && cause.message === 'no such table: room_unread',
      () => Effect.succeed(undefined),
    ),
  )

export const hasUnreadRoomPosts = (sql: Sql, thread: ThreadId) =>
  sql`
    SELECT 1 FROM room_unread JOIN room_members USING (thread_id, room)
    WHERE thread_id = ${thread} LIMIT 1
  `.pipe(Effect.map((rows) => rows.length > 0))
