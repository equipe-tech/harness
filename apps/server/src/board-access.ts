import {
  coordinationAccessSql,
  coordinationBindings,
} from '@harness/agent-loop/coordination-append'
import { turnOnRoom } from '@harness/agent-loop/room-posts'
import { receiptEvent } from '@harness/agent-loop/thread-store'
import { BoardAudience, BoardError, ObjectiveId } from '@harness/contracts/board'
import type { BoardGoal } from '@harness/contracts/board'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { RoomId } from '@harness/contracts/ids'
import { createTeamGroup } from '@harness/thread-runtime/coordination'
import { Effect, Equal, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { BoardExecution } from './board-execution.ts'
import { jsonDigest } from './json-digest.ts'

type Sql = SqlClient.SqlClient

export const BoardDirection = Schema.Struct({
  threadId: ThreadId,
  inputId: InputId,
  audience: Schema.NullOr(BoardAudience),
})

export type BoardDirection = typeof BoardDirection.Type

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
    SELECT 1 FROM threads WHERE id = ${actor.threadId} AND read_only = 0
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = threads.id)
      AND NOT EXISTS (
        SELECT 1 FROM thread_events WHERE thread_id=threads.id AND sequence>${actor.sequence}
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

export const boardAudience = Effect.fnUntraced(function* (
  sql: Sql,
  actor: Pick<BoardExecution, 'kind' | 'threadId'>,
) {
  if (actor.kind !== 'User') {
    return yield* refused()
  }

  const [row] = yield* sql<{ readonly groupId: string | null; readonly project: string }>`
    SELECT json_extract(thread_group, '$.id') AS groupId, COALESCE(project,cwd) AS project
    FROM threads WHERE id = ${actor.threadId}
  `

  if (!row) {
    return yield* refused()
  }

  if (row.groupId === null) {
    return null
  }

  const [log] = yield* sql<{
    readonly room: RoomId
    readonly sequence: number
    readonly revision: number
    readonly starting: number
  }>`
    SELECT r.id AS room, COALESCE(b.revision, 0) AS revision,
      (SELECT COALESCE(MAX(sequence), 0) FROM room_posts WHERE room = r.id) AS sequence,
      EXISTS (
        SELECT 1 FROM room_members m JOIN thread_starts s ON s.id = m.thread_id
        WHERE m.room = r.id
      ) AS starting
    FROM rooms r LEFT JOIN team_boards b ON b.room = r.id
    WHERE r.project = ${row.project} AND r.group_id = ${row.groupId}
  `

  if (!log) {
    return yield* new BoardError({ reason: 'RoomOff' })
  }

  if (log.starting) {
    return yield* refused()
  }

  const members = yield* sql<{ readonly id: ThreadId }>`
    SELECT thread_id AS id FROM room_members WHERE room = ${log.room} ORDER BY thread_id
  `

  return yield* Schema.decodeUnknownEffect(BoardAudience)({
    ...log,
    group: row.groupId,
    project: row.project,
    members: members.map(({ id }) => id),
  })
})

const soloRoom = Effect.fnUntraced(function* (sql: Sql, thread: ThreadId) {
  const group = yield* createTeamGroup(sql, thread)
  const { room } = yield* turnOnRoom(sql, group)

  return { ...group, room }
})

const bindRun = (sql: Sql, actor: BoardExecution, objective: ObjectiveId) =>
  sql`
    INSERT INTO board_runs(thread_id, run_id, objective, input_id, revoked)
    VALUES (${actor.threadId}, ${actor.runId}, ${objective}, ${actor.inputId}, 0)
    ON CONFLICT DO NOTHING
  `

export const openObjective = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  goal: BoardGoal,
  direction: BoardDirection,
) {
  if (
    actor.kind !== 'User' ||
    actor.threadId !== direction.threadId ||
    actor.inputId !== direction.inputId
  ) {
    return yield* refused()
  }

  const audience = yield* boardAudience(sql, actor)

  if (!Equal.equals(audience, direction.audience)) {
    return yield* new BoardError({ reason: 'Changed' })
  }

  const { group, project, room } = audience ?? (yield* soloRoom(sql, actor.threadId))
  const objective = ObjectiveId.make('goal:' + jsonDigest([actor.threadId, actor.inputId]))

  yield* sql`
    INSERT INTO team_boards(room, project, group_id, revision)
    VALUES (${room}, ${project}, ${group}, 0)
    ON CONFLICT(room) DO NOTHING
  `

  const created = yield* sql`
    INSERT INTO board_objectives(id, room, origin, input_id, goal, criteria, revision, paused)
    VALUES (${objective}, ${room}, ${actor.threadId}, ${actor.inputId},
      ${goal.goal}, ${goal.criteria}, 1, 0) ON CONFLICT DO NOTHING RETURNING id
  `

  if (!created.length) {
    return yield* new BoardError({ reason: 'Conflict' })
  }

  yield* bindRun(sql, actor, objective)

  yield* accessObjective(sql, actor, objective)

  return { objective, revision: 1 }
})

const invitation = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  objective: ObjectiveId,
) {
  const [reserved] = yield* sql`
    SELECT 1 FROM board_invitations i JOIN board_objectives o ON i.objective = o.id
    LEFT JOIN room_members m ON m.room = o.room AND m.thread_id = i.source
    WHERE i.objective = ${objective} AND i.thread_id = ${actor.threadId}
      AND (i.input_id = ${actor.inputId} OR EXISTS (
        SELECT 1 FROM board_runs b JOIN thread_events q ON q.thread_id = b.thread_id
          AND ${receiptEvent(sql, sql`q.payload`)} AND json_extract(q.payload,'$.inputId') = b.input_id
        WHERE b.thread_id = i.thread_id AND b.input_id = ${actor.inputId} AND b.run_id = ${actor.runId}
          AND b.objective = i.objective AND b.revoked = 0 AND json_extract(q.payload,'$._tag') = 'InputQueued'
          AND json_extract(q.payload,'$.origin.request') = i.input_id
      ))
      AND i.source = ${actor.source} AND (
        (i.retired = 0 AND m.thread_id IS NOT NULL AND o.paused = 0)
        OR EXISTS (
          SELECT 1 FROM board_runs b WHERE b.objective = i.objective AND b.thread_id = i.thread_id
            AND b.input_id = i.input_id AND b.run_id = ${actor.runId} AND b.revoked = 0
        )
      )
  `

  if (!reserved) {
    return yield* refused()
  }

  yield* bindRun(sql, actor, objective)
})

export const accessObjective = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  objective: ObjectiveId,
) {
  if (actor.kind === 'Invitation') {
    yield* invitation(sql, actor, objective)
  }

  const [found] = yield* sql<
    BoardGoal & {
      readonly origin: ThreadId
      readonly room: RoomId
      readonly revision: number
      readonly paused: number
      readonly reviewer: ThreadId | null
      readonly generation: number
      readonly sealed: number | null
    }
  >`
    SELECT o.room, o.origin, o.revision, o.goal, o.criteria, o.paused, a.reviewer,a.generation,a.sealed_revision AS sealed
    FROM board_objectives o JOIN board_reviewers a ON a.objective=o.id
    JOIN board_runs b ON b.objective = o.id AND b.thread_id = ${actor.threadId}
    JOIN room_members m ON m.room = o.room AND m.thread_id = b.thread_id
    WHERE o.id = ${objective} AND b.revoked = 0
      AND b.input_id = ${actor.inputId} AND b.run_id = ${actor.runId}
  `

  if (!found) {
    return yield* refused()
  }

  return found
})
