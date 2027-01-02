import { readQuotaWindows } from '@harness/agent-loop/quota-ledger'
import type { LimitedAccount, LimitedRequest } from '@harness/agent-loop/request-limit'
import { answersUser } from '@harness/agent-loop/run-authority'
import type { ThreadCoordination } from '@harness/agent-loop/thread-coordination'
import { savedLifecycle } from '@harness/agent-loop/thread-event-filters'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import { latestThreadAccount } from '@harness/agent-loop/thread-store'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ObjectiveId } from '@harness/contracts/board'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { RoomError, RoomId } from '@harness/contracts/room'
import type { RoomAction, RoomSummary } from '@harness/contracts/room'
import { PausedMember, TeamLimitPause, teamLimitRange } from '@harness/contracts/team-limit'
import type { TeamLimit } from '@harness/contracts/team-limit'
import { matchingQuota, ResumeSchedule } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Schedule, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { resumedAfterPause } from './board-stopped-tasks.ts'
import { unavailable } from './workspace-unavailable.ts'

type Sql = SqlClient.SqlClient

export const teamLimitSchema = [
  `CREATE TABLE IF NOT EXISTS board_limits (
    objective TEXT PRIMARY KEY NOT NULL REFERENCES team_boards(objective) ON DELETE CASCADE,
    percent INTEGER NOT NULL CHECK (percent BETWEEN ${teamLimitRange.minimum} AND ${teamLimitRange.maximum})
  ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS board_limit_passes (
    thread_id TEXT PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`,
]

const limitOf = (sql: Sql, thread: ThreadId) =>
  Effect.map(
    sql<{ readonly member: ThreadId; readonly percent: number }>`
      SELECT m.thread_id AS member, l.percent
      FROM threads t JOIN room_members m ON m.thread_id = COALESCE(t.coordinator, t.id)
      JOIN team_boards b ON b.room = m.room JOIN board_limits l ON l.objective = b.objective
      WHERE t.id = ${thread} AND t.side_access IS NULL
    `,
    ([row]) => row,
  )

const reachedWindow = Effect.fnUntraced(function* (
  sql: Sql,
  percent: number,
  { provider, model, account }: LimitedAccount,
) {
  const windows = yield* readQuotaWindows(sql)({ provider, account })
  const now = yield* Clock.currentTimeMillis

  const { exhausted } = matchingQuota(
    { accounts: [{ provider, id: account, label: provider, windows }] },
    { provider, model, account },
    now,
    percent,
  )

  const [last] = exhausted.toSorted((a, b) => b.resetsAt - a.resetsAt)

  return (
    last &&
    ({ percent, account, window: last.window, resetsAt: last.resetsAt } satisfies TeamLimitPause)
  )
})

export const makeTeamLimit = (
  reader: Sql,
  writer: Sql,
  store: ThreadStore['Service'],
): NonNullable<ThreadCoordination['Service']['teamLimit']> => {
  const passed = Effect.fnUntraced(function* (member: ThreadId, runId: RunId) {
    const rows = yield* reader`
      SELECT 1 FROM board_limit_passes WHERE thread_id = ${member} AND run_id = ${runId}
    `

    return rows.length > 0
  })

  const exempt = Effect.fnUntraced(function* (
    member: ThreadId,
    { threadId, runId }: LimitedRequest,
  ) {
    const events = yield* store.read(member)

    if (threadId !== member) {
      const current = projectThreadRun(events).runId

      return current !== undefined && (yield* passed(member, current))
    }

    if (!answersUser(events, runId)) {
      return yield* passed(member, runId)
    }

    yield* writer`
      INSERT INTO board_limit_passes (thread_id, run_id) VALUES (${member}, ${runId})
      ON CONFLICT (thread_id) DO UPDATE SET run_id = excluded.run_id
    `

    return true
  })

  const refused = Effect.fnUntraced(function* (request: LimitedRequest) {
    const limit = yield* limitOf(reader, request.threadId)
    const account = limit && (yield* request.account)

    const pause =
      limit && account && (yield* reachedWindow(reader, limit.percent, { ...request, account }))

    return pause && !(yield* exempt(limit.member, request)) ? pause : undefined
  })

  return {
    check: (request) =>
      refused(request).pipe(
        Effect.retry({ times: 2, schedule: Schedule.exponential('50 millis') }),
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning('Could not check the team limit.', { id: request.threadId, error }),
            undefined,
          ),
        ),
      ),
    reached: (thread, target) =>
      limitOf(reader, thread).pipe(
        Effect.flatMap((limit) =>
          limit ? reachedWindow(reader, limit.percent, target) : Effect.undefined,
        ),
        Effect.mapError(unavailable),
      ),
  }
}

export const saveTeamLimit = Effect.fnUntraced(function* (
  sql: Sql,
  { project, group }: RoomSummary,
  { room, percent }: Extract<RoomAction, { _tag: 'SetLimit' }>,
) {
  const [board] = yield* sql<{ readonly objective: ObjectiveId }>`
    SELECT objective FROM team_boards
    WHERE room = ${room} AND project = ${project} AND group_id = ${group}
  `

  if (!board) {
    return yield* new RoomError({ reason: 'Changed' })
  }

  const { objective } = board

  yield* percent === null
    ? sql`DELETE FROM board_limits WHERE objective = ${objective}`
    : sql`
        INSERT INTO board_limits (objective, percent) VALUES (${objective}, ${percent})
        ON CONFLICT (objective) DO UPDATE SET percent = excluded.percent
      `

  return objective
})

const decodePaused = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      room: RoomId,
      thread: PausedMember.fields.thread,
      runId: PausedMember.fields.runId,
      stopSequence: PausedMember.fields.stopSequence,
      pause: Schema.fromJsonString(TeamLimitPause),
      job: Schema.NullOr(Schema.fromJsonString(ResumeSchedule)),
    }),
  ),
)

export const pausedMembers = (sql: Sql, rooms: ReadonlyArray<RoomId>) =>
  sql`
    SELECT m.room, m.thread_id AS thread, stop.sequence AS stopSequence,
      json_extract(stop.payload, '$.runId') AS runId,
      json_extract(stop.payload, '$.teamLimit') AS pause, q.job
    FROM room_members m JOIN thread_events stop ON stop.thread_id = m.thread_id
      AND stop.sequence = (
        SELECT max(sequence) FROM thread_events
        WHERE thread_id = m.thread_id AND ${sql.literal(savedLifecycle)}
      )
    LEFT JOIN thread_quota_resumes q ON q.thread_id = m.thread_id
      AND json_extract(q.job, '$.stopSequence') = stop.sequence
    WHERE m.room IN ${sql.in(rooms)} AND json_type(stop.payload, '$.teamLimit') = 'object'
      AND NOT ${sql.literal(resumedAfterPause('stop'))}
    ORDER BY m.thread_id
  `.pipe(
    Effect.flatMap(decodePaused),
    Effect.map((rows) =>
      rows.map(({ room, pause, job, ...member }) => ({
        room,
        member: { ...pause, ...member, ...(job && { schedule: job }) } satisfies PausedMember,
      })),
    ),
  )

export const teamLimits = Effect.fnUntraced(function* (sql: Sql, rooms: ReadonlyArray<RoomId>) {
  const limits = rooms.length
    ? yield* sql<{ readonly room: RoomId; readonly percent: number }>`
        SELECT b.room, l.percent FROM board_limits l JOIN team_boards b ON b.objective = l.objective
        WHERE b.room IN ${sql.in(rooms)}
      `
    : []

  if (!limits.length) {
    return new Map<RoomId, TeamLimit>()
  }

  const limited = limits.map(({ room }) => room)

  const members = yield* sql<{
    readonly room: RoomId
    readonly thread: ThreadId
    readonly model: string
    readonly account: string | null
  }>`
    SELECT m.room, t.id AS thread, t.model, ${latestThreadAccount(sql, sql`t.id`)} AS account
    FROM room_members m JOIN threads t ON t.id = m.thread_id
    WHERE m.room IN ${sql.in(limited)} ORDER BY t.id
  `

  const paused = yield* pausedMembers(sql, limited)

  return new Map(
    limits.map(({ room, percent }): [RoomId, TeamLimit] => [
      room,
      {
        percent,
        members: members.flatMap(({ room: of, account, ...member }) =>
          of === room ? [{ ...member, ...(account !== null && { account }) }] : [],
        ),
        paused: paused.flatMap(({ room: of, member }) => (of === room ? [member] : [])),
      },
    ]),
  )
})
