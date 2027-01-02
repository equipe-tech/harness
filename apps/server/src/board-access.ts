import {
  coordinationAccessSql,
  coordinationBindings,
} from '@harness/agent-loop/coordination-append'
import { turnOnRoom } from '@harness/agent-loop/room-posts'
import { BoardAudience, BoardError, ObjectiveId } from '@harness/contracts/board'
import type { RoomId, ThreadId } from '@harness/contracts/ids'
import { createTeamGroup } from '@harness/thread-runtime/coordination'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { BoardExecution } from './board-execution.ts'
import { jsonDigest } from './json-digest.ts'

type Sql = SqlClient.SqlClient

export type TeamBoard = {
  readonly objective: ObjectiveId
  readonly room: RoomId
  readonly origin: ThreadId
  readonly revision: number
  readonly slots: number
  readonly criteria: string | null
  readonly reviewer: ThreadId | null
  readonly generation: number | null
  readonly version: number | null
  readonly sealed: number | null
}

export const activeMember = `t.read_only = 0 AND NOT EXISTS (
  SELECT 1 FROM thread_starts WHERE id = t.id
)`

export const boardReaders = (sql: Sql) => sql`
  FROM team_boards b JOIN rooms r ON r.id=b.room AND r.project=b.project AND r.group_id=b.group_id
  JOIN room_members m ON m.room=b.room JOIN threads t ON t.id=m.thread_id
  WHERE ${sql.literal(activeMember)}
    AND NOT EXISTS (SELECT 1 FROM projects WHERE path=b.project AND removed_at IS NOT NULL)
`

export const boardFailure = (reason: BoardError['reason']) => new BoardError({ reason })

const refused = () => new BoardError({ reason: 'Denied' })

export const guardBoardRun = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  waiting = false,
) {
  const allowed = yield* sql.unsafe(
    coordinationAccessSql,
    coordinationBindings({ coordination: { source: actor.threadId } }),
  )

  const [current] = yield* sql`
    SELECT 1 FROM threads t WHERE t.id = ${actor.threadId} AND ${sql.literal(activeMember)}
      AND NOT EXISTS (
        SELECT 1 FROM thread_events WHERE thread_id=t.id AND sequence>${actor.sequence}
        ${
          waiting
            ? sql`AND json_extract(payload,'$._tag') NOT IN (
          'ThreadRequestProgress','ThreadRequestClosed','ThreadNotificationSkipped','ThreadNoticeQueued'
        )`
            : sql``
        }
      )
  `

  if (!allowed.length || !current) {
    return yield* refused()
  }
})

export const boardAudience = Effect.fnUntraced(function* (sql: Sql, thread: ThreadId) {
  const [row] = yield* sql<{ readonly groupId: string | null; readonly project: string }>`
    SELECT json_extract(thread_group, '$.id') AS groupId, COALESCE(project,cwd) AS project
    FROM threads WHERE id = ${thread}
  `

  if (!row) {
    return yield* refused()
  }

  if (row.groupId === null) {
    return null
  }

  const [found] = yield* sql<{ readonly room: RoomId; readonly starting: number }>`
    SELECT r.id AS room, EXISTS (
      SELECT 1 FROM room_members m JOIN thread_starts s ON s.id = m.thread_id WHERE m.room = r.id
    ) AS starting
    FROM rooms r WHERE r.project = ${row.project} AND r.group_id = ${row.groupId}
  `

  if (!found) {
    return yield* new BoardError({ reason: 'RoomOff' })
  }

  if (found.starting) {
    return yield* refused()
  }

  const members = yield* sql<{ readonly id: ThreadId }>`
    SELECT thread_id AS id FROM room_members WHERE room = ${found.room} ORDER BY thread_id
  `

  return yield* Schema.decodeUnknownEffect(BoardAudience)({
    room: found.room,
    group: row.groupId,
    project: row.project,
    members: members.map(({ id }) => id),
  })
})

export const coversAudience = (approved: BoardAudience, latest: BoardAudience) =>
  approved.project === latest.project &&
  approved.group === latest.group &&
  approved.room === latest.room &&
  latest.members.every((member) => approved.members.includes(member))

const soloRoom = Effect.fnUntraced(function* (sql: Sql, thread: ThreadId) {
  const group = yield* createTeamGroup(sql, thread)
  const { room } = yield* turnOnRoom(sql, group)

  return { ...group, room }
})

export const openBoard = Effect.fnUntraced(function* (
  sql: Sql,
  thread: ThreadId,
  audience: BoardAudience | null,
  slots: number,
) {
  const { group, project, room } = audience ?? (yield* soloRoom(sql, thread))
  const objective = ObjectiveId.make('board:' + jsonDigest(room))

  yield* sql`
    INSERT INTO team_boards(room, objective, project, group_id, origin, revision, slots)
    VALUES (${room}, ${objective}, ${project}, ${group}, ${thread}, 1, ${slots})
  `

  return { objective, revision: 1 }
})

export const currentBoard = Effect.fnUntraced(function* (
  sql: Sql,
  { kind, threadId, runId }: Pick<BoardExecution, 'kind' | 'threadId' | 'runId'>,
) {
  const [board] = yield* sql<TeamBoard>`
    SELECT b.objective, b.room, b.origin, b.revision, b.slots, a.criteria, a.reviewer,
      a.generation, a.generation + a.changes AS version, a.sealed_revision AS sealed
    FROM room_members m JOIN team_boards b ON b.room = m.room
    LEFT JOIN board_reviewers a ON a.objective = b.objective
    WHERE m.thread_id = ${threadId} AND (${kind} = 'User' OR EXISTS (
      SELECT 1 FROM board_runs
      WHERE thread_id = m.thread_id AND run_id = ${runId} AND objective = b.objective AND revoked = 0
    ))
  `

  return board
})

export const accessBoard = (sql: Sql, actor: Pick<BoardExecution, 'kind' | 'threadId' | 'runId'>) =>
  Effect.flatMap(currentBoard(sql, actor), (board) =>
    board ? Effect.succeed(board) : Effect.fail(refused()),
  )

export const activeGuaranteeSql = 'a.criteria IS NOT NULL AND a.sealed_revision IS NULL'

export const activeGuarantee = ({ criteria, generation, reviewer, sealed }: TeamBoard) =>
  criteria !== null && generation !== null && sealed === null
    ? { criteria, generation, reviewer }
    : undefined
