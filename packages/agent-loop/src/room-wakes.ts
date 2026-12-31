import type { ThreadId } from '@harness/contracts/ids'
import { RoomError } from '@harness/contracts/room'
import type { RoomAction, RoomBudget, RoomId, RoomSummary } from '@harness/contracts/room'
import { Clock, Duration, Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { savedWatches } from './background-waits.ts'
import { WriterOperation } from './database-statements.ts'

type Sql = SqlClient.SqlClient

const limits = { interactive: 32, autonomous: 512 }

type Budget = Pick<RoomBudget, 'preset' | 'used'> & { readonly deadline: number | null }

export const roomBudget = (sql: Sql, room: RoomId) =>
  sql<Budget>`
    SELECT COALESCE(b.preset, 'interactive') AS preset, b.deadline,
      (SELECT COUNT(*) FROM room_wakes WHERE room = ${room} AND counted = 1) AS used
    FROM (SELECT 1) LEFT JOIN room_budgets b ON b.room = ${room}
  `.pipe(
    Effect.map(([row]): RoomBudget => {
      const { preset, used, deadline } = row ?? { preset: 'interactive', used: 0, deadline: null }

      return { preset, used, limit: limits[preset], ...(deadline !== null && { deadline }) }
    }),
  )

export const roomListeners = (sql: Sql, room: RoomId) =>
  sql<{ readonly thread: ThreadId }>`
    SELECT thread_id AS thread FROM background_waits WHERE input_id IS NULL
      AND json_extract(watch, '$.target.kind') = 'room' AND json_extract(watch, '$.target.room') = ${room}
      AND json_type(watch, '$.outcome') IS NULL
  `.pipe(Effect.map((rows) => new Set(rows.map(({ thread }) => thread))))

type Candidate = {
  readonly thread: ThreadId
  readonly id: number
  readonly posts: number
  readonly author: ThreadId | null
  readonly sequence: number
}

const candidates = (sql: Sql, room: RoomId, now: number) => sql<Candidate>`
  WITH matches AS (
    SELECT w.thread_id AS thread, w.id, json_extract(w.watch, '$.startedAt') AS started,
      COUNT(*) AS posts, MAX(p.author IS NULL) AS free,
      MAX(CASE WHEN b.sequence IS NULL THEN u.sequence END) AS newest
    FROM background_waits w
    JOIN room_members m ON m.thread_id = w.thread_id AND m.room = ${room}
    JOIN rooms r ON r.id = m.room
    JOIN room_unread u ON u.thread_id = m.thread_id AND u.room = m.room
    JOIN room_posts p ON p.room = u.room AND p.sequence = u.sequence
    LEFT JOIN room_blocked b ON b.thread_id = u.thread_id AND b.room = u.room AND b.sequence = u.sequence
    WHERE w.ready = 1 AND w.input_id IS NULL
      AND json_extract(w.watch, '$.target.kind') = 'room'
      AND json_extract(w.watch, '$.target.room') = ${room}
      AND json_type(w.watch, '$.outcome') IS NULL AND json_extract(w.watch, '$.deadline') > ${now}
      AND (u.mentioned = 1 OR json_extract(w.watch, '$.target.until') = 'post')
      AND NOT EXISTS (SELECT 1 FROM workspace_settings WHERE name = 'coordination' AND value = 'false')
      AND NOT EXISTS (SELECT 1 FROM projects WHERE path = r.project AND removed_at IS NOT NULL)
    GROUP BY w.thread_id, w.id
  )
  SELECT m.thread, m.id, m.posts, CASE WHEN NOT m.free THEN p.author END AS author, p.sequence
  FROM matches m JOIN room_posts p ON p.room = ${room} AND p.sequence = m.newest
  ORDER BY m.started, m.id
`

export const roomPaused = ({ used, limit, deadline }: RoomBudget, now: number) =>
  used >= limit || (deadline !== undefined && now >= deadline)

export const meetRoomWatches = Effect.fnUntraced(function* (sql: Sql, room: RoomId, now: number) {
  const budget = yield* roomBudget(sql, room)
  const watches = savedWatches(sql)
  const met: Array<ThreadId> = []
  let { used } = budget

  for (const { thread, id, posts, author, sequence } of yield* candidates(sql, room, now)) {
    if (author !== null && roomPaused({ ...budget, used }, now)) {
      continue
    }

    const settled = yield* watches.settle(thread, id, {
      result: 'met',
      output: '',
      room: { posts },
      finishedAt: now,
    })

    if (!settled) {
      continue
    }

    met.push(thread)

    if (author !== null) {
      yield* sql`
        INSERT INTO room_wakes (thread_id, id, room, author, sequence, woken_at)
        VALUES (${thread}, ${id}, ${room}, ${author}, ${sequence}, ${now})
      `

      used++
    }
  }

  return { met, paused: roomPaused({ ...budget, used }, now) }
})

const transaction = <A, E>(effect: Effect.Effect<A, E>, sql: Sql) =>
  sql.withTransaction(effect).pipe(Effect.provideService(WriterOperation, 'Room'))

export const recheckRoom = Effect.fnUntraced(function* (sql: Sql, room: RoomId) {
  return yield* meetRoomWatches(sql, room, yield* Clock.currentTimeMillis)
}, transaction)

export const setRoomBudget = Effect.fnUntraced(function* (
  sql: Sql,
  { project, group }: RoomSummary,
  { room, budget }: Extract<RoomAction, { _tag: 'SetBudget' }>,
) {
  const now = yield* Clock.currentTimeMillis

  const found = yield* sql`
    SELECT 1 FROM rooms WHERE id = ${room} AND project = ${project} AND group_id = ${group}
  `

  if (!found.length) {
    return yield* new RoomError({ reason: 'Changed' })
  }

  const deadline =
    budget.preset === 'autonomous' ? now + Duration.toMillis(Duration.hours(budget.hours)) : null

  yield* sql`
    INSERT INTO room_budgets (room, preset, deadline) VALUES (${room}, ${budget.preset}, ${deadline})
    ON CONFLICT(room) DO UPDATE SET preset = excluded.preset, deadline = excluded.deadline
  `

  yield* sql`UPDATE room_wakes SET counted = 0 WHERE room = ${room} AND counted = 1`

  yield* sql`DELETE FROM room_wakes WHERE room = ${room} AND counted = 0 AND woken_at <= ${now - Duration.toMillis('5 minutes')}`

  return yield* meetRoomWatches(sql, room, now)
}, transaction)
