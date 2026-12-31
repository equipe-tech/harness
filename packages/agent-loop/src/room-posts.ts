import { ThreadId } from '@harness/contracts/ids'
import type { InputId, RunId } from '@harness/contracts/ids'
import { mentionsFit, sameMentions } from '@harness/contracts/mention'
import {
  RoomDelivery,
  RoomError,
  RoomId,
  roomLimits,
  RoomPost,
  roomTextLength,
} from '@harness/contracts/room'
import type {
  PostToRoom,
  ReadRoomPosts,
  RoomPage,
  RoomPostId,
  RoomSummary,
} from '@harness/contracts/room'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Clock, Data, Effect, Predicate, Schema } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import { coordinationAccessSql, coordinationBindings } from './coordination-append.ts'
import { WriterOperation } from './database-statements.ts'
import { insertRoomDeliveries, resendRoomDeliveries, roomMarks } from './room-deliveries.ts'
import { meetRoomWatches, roomBudget, roomListeners, roomPaused } from './room-wakes.ts'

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
    SELECT u.room, u.sequence, u.mentioned, p.author, p.text, p.posted_at AS postedAt,
      COUNT(*) OVER () AS unread
    FROM room_unread u JOIN room_posts p ON p.room = u.room AND p.sequence = u.sequence
    WHERE u.thread_id = ${thread} ORDER BY u.sequence DESC LIMIT ${roomLimits.postsPerRead}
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

type Log = { readonly room: RoomId; readonly total: number }

const latestSequence = (sql: Sql) =>
  sql`(SELECT COALESCE(MAX(sequence), 0) FROM room_posts WHERE room = r.id)`

const removedProject = (sql: Sql) =>
  sql`EXISTS (SELECT 1 FROM projects WHERE path = r.project AND removed_at IS NOT NULL)`

export const roomInfo = (sql: Sql, { project, group }: RoomSummary) =>
  sql<Log & { readonly collaboration: number; readonly removed: number }>`
    SELECT r.id AS room, ${latestSequence(sql)} AS total,
      NOT EXISTS (SELECT 1 FROM workspace_settings WHERE name = 'coordination' AND value = 'false')
        AS collaboration, ${removedProject(sql)} AS removed
    FROM rooms r WHERE r.project = ${project} AND r.group_id = ${group}
  `.pipe(
    Effect.map(
      ([row]) => row && { ...row, collaboration: !row.removed && row.collaboration === 1 },
    ),
  )

export const roomSummaries = (sql: Sql) => sql<RoomSummary>`
  SELECT project, group_id AS "group" FROM rooms r
  WHERE NOT ${removedProject(sql)} AND EXISTS (SELECT 1 FROM room_members WHERE room = r.id)
  ORDER BY project, group_id
`

class RoomPostRefused extends Data.TaggedError('RoomPostRefused')<{
  readonly reason: 'Refused' | 'RunLimit' | 'Self'
}> {}

export const agentRoom = Effect.fnUntraced(function* (sql: Sql, source: ThreadId) {
  const access = yield* sql.unsafe(
    coordinationAccessSql,
    coordinationBindings({ coordination: { source } }),
  )

  if (access.length === 0) {
    return yield* new RoomPostRefused({ reason: 'Refused' })
  }

  const [found] = yield* sql<Log & { readonly name: string }>`
    SELECT r.id AS room, ${latestSequence(sql)} AS total, COALESCE(json_extract(t.thread_group, '$.name'), r.group_id) AS name
    FROM room_members m JOIN rooms r ON m.room = r.id JOIN threads t ON t.id = m.thread_id
    WHERE m.thread_id = ${source}
  `

  if (!found) {
    return yield* new RoomError({ reason: 'Off' })
  }

  return found
})

const decodePosts = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...RoomPost.fields,
      room: RoomId,
      author: Schema.NullOr(ThreadId),
      text: Schema.NonEmptyString,
      mentions: Schema.fromJsonString(RoomPost.fields.mentions),
      marks: Schema.NullOr(roomMarks),
      deliveries: Schema.fromJsonString(Schema.Array(RoomDelivery)),
    }),
  ),
)

const postsWhere = Effect.fnUntraced(function* (sql: Sql, where: Statement.Fragment) {
  const rows = yield* sql`
    SELECT p.room, p.id, p.sequence, p.posted_at AS at, p.author, p.text, p.mentions, p.marks, (
      SELECT json_group_array(json_patch('{}', json_object(
        'thread', thread_id, 'state', state, 'reason', reason
      )) ORDER BY thread_id)
      FROM room_deliveries WHERE room = p.room AND sequence = p.sequence
    ) AS deliveries
    FROM room_posts p WHERE ${where}
  `.pipe(Effect.flatMap(decodePosts))

  return rows.map(({ room, author, marks, deliveries, ...fields }) => {
    const post: RoomPost =
      author === null
        ? { ...fields, author: { _tag: 'User' }, marks: marks ?? [], deliveries }
        : { ...fields, author: { _tag: 'Thread', thread: author } }

    return { room, post }
  })
})

export const roomPost = (sql: Sql, id: RoomPostId) =>
  postsWhere(sql, sql`p.id = ${id}`).pipe(Effect.map(([saved]) => saved))

export const roomPage = Effect.fnUntraced(function* (
  sql: Sql,
  { room, total }: Log,
  { before, limit }: Pick<ReadRoomPosts, 'before' | 'limit'>,
) {
  const page = sql`
    p.room = ${room} AND p.sequence < ${before ?? total + 1}
    ORDER BY p.sequence DESC LIMIT ${limit}
  `

  const rows = yield* postsWhere(sql, page)
  const posts = rows.reverse().map(({ post }) => post)

  return { room, posts, hasOlder: (posts[0]?.sequence ?? 0) > 1, total } satisfies RoomPage
})

type AgentPost = {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly post: RoomPostId
  readonly text: string
  readonly mention?: ReadonlyArray<ThreadId>
}

const checkMentions = Effect.fnUntraced(function* (
  sql: Sql,
  room: RoomId,
  mentions: ReadonlyArray<ThreadId>,
) {
  if (mentions.length > roomLimits.mentions) {
    return yield* new RoomError({ reason: 'TooManyMentions' })
  }

  if (mentions.length === 0) {
    return
  }

  const missing = yield* sql<{ readonly thread: ThreadId }>`
    SELECT value AS thread FROM json_each(${JSON.stringify(mentions)}) WHERE NOT EXISTS (
      SELECT 1 FROM room_members WHERE room = ${room} AND thread_id = value
    )
  `

  if (missing.length > 0) {
    return yield* new RoomError({
      reason: 'NotMember',
      threads: missing.map(({ thread }) => thread),
    })
  }
})

const insertPost = Effect.fnUntraced(function* (
  sql: Sql,
  { room, total }: Log,
  input: AgentPost | PostToRoom,
  mentions: ReadonlyArray<ThreadId>,
  now: number,
) {
  const sequence = total + 1
  const author = 'threadId' in input ? input.threadId : null
  const run = 'runId' in input ? input.runId : null
  const ranges = 'mentions' in input ? JSON.stringify(input.mentions) : null

  yield* sql`
    INSERT INTO room_posts (room, sequence, id, author, run_id, text, mentions, marks, posted_at)
    VALUES (${room}, ${sequence}, ${input.post}, ${author}, ${run}, ${input.text},
      ${JSON.stringify(mentions)}, ${ranges}, ${now})
  `

  if (author === null && mentions.length > 0) {
    return { sequence, receivers: [] }
  }

  const rows = yield* sql<{ readonly thread: ThreadId }>`
    INSERT INTO room_unread (thread_id, room, sequence, mentioned)
    SELECT thread_id, room, ${sequence}, ${Number(mentions.length > 0)}
    FROM room_members WHERE room = ${room} AND thread_id IS NOT ${author}
      ${mentions.length ? sql`AND thread_id IN ${sql.in(mentions)}` : sql``}
    RETURNING thread_id AS thread
  `

  return { sequence, receivers: rows.map(({ thread }) => thread) }
})

const handoff = <R extends RoomId | undefined>(room: R, changed: boolean) => ({
  room,
  changed,
  receivers: new Array<ThreadId>(),
  recipients: new Array<ThreadId>(),
})

const receipt = (
  { room, post }: { room: RoomId; post: RoomPost },
  repeated: boolean,
  receivers: ReadonlyArray<ThreadId> = [],
) => ({
  ...handoff(room, false),
  met: new Array<ThreadId>(),
  post,
  repeated,
  receivers,
  recipients:
    post.deliveries?.filter(({ state }) => state === 'Sending').map(({ thread }) => thread) ?? [],
})

const savedPost = Effect.fnUntraced(function* (sql: Sql, id: RoomPostId) {
  const saved = yield* roomPost(sql, id)

  return saved ?? (yield* Effect.die('Missing room post'))
})

const posting = <A, E>(effect: Effect.Effect<A, E>, sql: Sql) =>
  sql.withTransaction(effect).pipe(Effect.provideService(WriterOperation, 'Room'))

export const savePost = Effect.fnUntraced(function* (sql: Sql, input: AgentPost) {
  const saved = yield* roomPost(sql, input.post)

  if (saved) {
    const listening = yield* roomListeners(sql, saved.room, saved.post.sequence)
    const paused = roomPaused(yield* roomBudget(sql, saved.room), yield* Clock.currentTimeMillis)

    return { ...receipt(saved, true), listening, paused }
  }

  const { threadId, runId, text } = input

  if (!text || roomTextLength(text) > roomLimits.characters) {
    return yield* new RoomError({ reason: 'TooLong' })
  }

  const log = yield* agentRoom(sql, threadId)

  const [count] = yield* sql<{ readonly posts: number }>`
    SELECT COUNT(*) AS posts FROM room_posts WHERE author = ${threadId} AND run_id = ${runId}
  `

  if (count && count.posts >= roomLimits.postsPerRun) {
    return yield* new RoomPostRefused({ reason: 'RunLimit' })
  }

  const mentions = [...new Set(input.mention)]

  if (mentions.includes(threadId)) {
    return yield* new RoomPostRefused({ reason: 'Self' })
  }

  yield* checkMentions(sql, log.room, mentions)

  const now = yield* Clock.currentTimeMillis
  const { sequence, receivers } = yield* insertPost(sql, log, input, mentions, now)

  const listening = mentions.length
    ? yield* roomListeners(sql, log.room, sequence, now)
    : new Set<ThreadId>()

  const result = yield* meetRoomWatches(sql, log.room, now)

  return { ...receipt(yield* savedPost(sql, input.post), false, receivers), listening, ...result }
}, posting)

const invalid = () => new WorkspaceError({ reason: 'InvalidInput' })

const sameUserPost = (post: RoomPost, input: PostToRoom) =>
  post.author._tag === 'User' &&
  post.text === input.text &&
  sameMentions(post.marks ?? [], input.mentions)

const userMentions = Effect.fnUntraced(function* ({ text, mentions }: PostToRoom) {
  if (!text || roomTextLength(text) > roomLimits.characters) {
    return yield* new RoomError({ reason: 'TooLong' })
  }

  if (!mentionsFit(text, mentions, [])) {
    return yield* invalid()
  }

  const threads = new Set<ThreadId>()

  for (const { target } of mentions) {
    if (target._tag !== 'Thread') {
      return yield* invalid()
    }

    threads.add(target.thread)
  }

  return [...threads]
})

const userPostLog = Effect.fnUntraced(function* (sql: Sql, input: PostToRoom) {
  const saved = yield* roomPost(sql, input.post)
  const log = yield* roomInfo(sql, input)

  if (saved && (saved.room !== log?.room || !sameUserPost(saved.post, input))) {
    return yield* invalid()
  }

  if (!log) {
    return yield* new RoomError({ reason: 'Off' })
  }

  if (input.room !== log.room || (input.resend && !saved)) {
    return yield* new RoomError({ reason: 'Changed' })
  }

  return { log, saved }
})

export const savePostOfUser = Effect.fnUntraced(function* (
  sql: Sql,
  input: PostToRoom,
  inputId: (thread: ThreadId) => InputId,
) {
  const { log, saved } = yield* userPostLog(sql, input)

  if (saved && !input.resend) {
    return receipt(saved, true)
  }

  if (!log.collaboration) {
    return yield* new RoomError({ reason: 'CollaborationOff' })
  }

  const now = yield* Clock.currentTimeMillis

  if (saved) {
    const met = yield* resendRoomDeliveries(sql, log.room, saved.post.sequence, now)

    return { ...receipt(yield* savedPost(sql, input.post), true), met }
  }

  const mentions = yield* userMentions(input)

  yield* checkMentions(sql, log.room, mentions)

  const { sequence, receivers } = yield* insertPost(sql, log, input, mentions, now)

  yield* insertRoomDeliveries(sql, log.room, sequence, mentions, inputId, now)

  const { met } = yield* meetRoomWatches(sql, log.room, now)

  return { ...receipt(yield* savedPost(sql, input.post), false, receivers), met }
}, posting)

const coordinators = (sql: Sql, project: string, group: string) => sql`
  SELECT 1 FROM threads
  WHERE coordinator IS NULL AND COALESCE(project, cwd) = ${project}
    AND json_valid(thread_group) AND json_extract(thread_group, '$.id') = ${group}
`

const transaction = <A, E>(effect: Effect.Effect<A, E>, sql: Sql) => sql.withTransaction(effect)

export const turnOnRoom = Effect.fnUntraced(function* (sql: Sql, { project, group }: RoomSummary) {
  const [found] = yield* sql<{ readonly id: RoomId; readonly project: string }>`
    SELECT id, project FROM rooms WHERE group_id = ${group}
  `

  if (found?.project === project) {
    return handoff(found.id, false)
  }

  const members = yield* sql`${coordinators(sql, project, group)} AND archived_at IS NULL LIMIT 1`

  if (!members.length) {
    return yield* new RoomError({ reason: 'NotMember' })
  }

  if (found) {
    if ((yield* sql`${coordinators(sql, found.project, group)} LIMIT 1`).length) {
      return yield* new RoomError({ reason: 'Split' })
    }

    yield* sql`UPDATE rooms SET project = ${project} WHERE id = ${found.id}`

    return handoff(found.id, true)
  }

  const room = RoomId.make(crypto.randomUUID())

  yield* sql`
    INSERT INTO rooms (id, project, group_id, created_at)
    VALUES (${room}, ${project}, ${group}, ${yield* Clock.currentTimeMillis})
  `

  return handoff(room, true)
}, transaction)

export const turnOffRoom = Effect.fnUntraced(function* (
  sql: Sql,
  target: RoomSummary & { readonly room: RoomId },
  sequence: number,
) {
  const log = yield* roomInfo(sql, target)

  if (!log) {
    return handoff(undefined, false)
  }

  if (log.room !== target.room || log.total !== sequence) {
    return yield* new RoomError({ reason: 'Changed' })
  }

  yield* sql`DELETE FROM rooms WHERE id = ${log.room}`

  return handoff(log.room, true)
}, transaction)
