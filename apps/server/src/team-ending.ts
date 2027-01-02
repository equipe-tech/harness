import { readHeldWaits } from '@harness/agent-loop/background-waits'
import { eventWriter } from '@harness/agent-loop/event-writer'
import { startsQueuedInput } from '@harness/agent-loop/outcome-wakes'
import { serverDatabase } from '@harness/agent-loop/thread-database'
import { deliverySettlement, receiptEvent, requestedEvent } from '@harness/agent-loop/thread-store'
import type { ObjectiveId } from '@harness/contracts/board'
import type { GroupThreads, ProjectGroups } from '@harness/contracts/coordination'
import type { InputId, RoomId, ThreadId } from '@harness/contracts/ids'
import { RoomError } from '@harness/contracts/room'
import type { RoomFailure } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import {
  changeThreadGroup,
  confirmedTeam,
  existingGroup,
} from '@harness/thread-runtime/coordination'
import { storedThreadSettings } from '@harness/thread-runtime/thread-settings'
import { Effect, Fiber } from 'effect'
import type { SqlClient } from 'effect/sql'

import { pendingBoardReports } from './board-reports.ts'
import type { makeBoardReports } from './board-reports.ts'
import { teamAudience } from './team-audience.ts'
import { unstartedAgents } from './team-stop.ts'
import type { TeamStop } from './team-stop.ts'
import type { ThreadExecution } from './thread-execution.ts'
import { unavailable } from './workspace-unavailable.ts'

type Sql = SqlClient.SqlClient

type Request = typeof GroupThreads.Type

const changed = () => new RoomError({ reason: 'Changed' })

const translate = (error: { readonly _tag: string }): RoomFailure =>
  error instanceof RoomError || error instanceof WorkspaceError ? error : unavailable()

const confirmTeam = Effect.fnUntraced(function* (sql: Sql, request: Request) {
  const { project, group = '', confirmsTeam } = request
  const room = yield* confirmedTeam(sql, { project, group }, confirmsTeam)

  if (room === undefined) {
    return yield* changed()
  }

  yield* existingGroup(sql, request).pipe(Effect.catchTag('WorkspaceError', changed))

  return { project, group, room }
})

const workingMembers = (sql: Sql, room: RoomId) => {
  const { readRun } = storedThreadSettings(sql)

  return sql<{ readonly id: ThreadId }>`
    SELECT thread_id AS id FROM room_members WHERE room = ${room} ORDER BY thread_id
  `.pipe(
    Effect.flatMap(
      Effect.filter(({ id }) =>
        Effect.gen(function* () {
          const [starts] = yield* sql.unsafe(`SELECT 1 WHERE ${startsQueuedInput('?1')}`, [id])

          return (
            starts !== undefined ||
            (yield* readRun(id)).runId !== undefined ||
            (yield* readHeldWaits(sql, id)) !== null
          )
        }),
      ),
    ),
    Effect.map((rows) => rows.map(({ id }) => id)),
  )
}

const unsentRequests = (sql: Sql, room: RoomId) => sql<{
  readonly source: ThreadId
  readonly request: InputId
}>`
  SELECT e.thread_id AS source, json_extract(e.payload, '$.request') AS request
  FROM (
    SELECT thread_id, sequence, payload FROM thread_events INDEXED BY thread_events_requests
    WHERE ${requestedEvent(sql)}
  ) e
  WHERE json_type(e.payload, '$.invitation') IS NULL
    AND json_extract(e.payload, '$.target') IN (SELECT thread_id FROM room_members WHERE room = ${room})
    AND NOT EXISTS (
      SELECT 1 FROM thread_events WHERE thread_id = json_extract(e.payload, '$.target')
        AND ${receiptEvent(sql)}
        AND json_extract(payload, '$.inputId') = json_extract(e.payload, '$.request')
    )
    AND NOT EXISTS (
      SELECT 1 FROM thread_events WHERE thread_id = e.thread_id AND sequence > e.sequence
        AND ${deliverySettlement(sql)}
        AND json_extract(payload, '$._tag') = 'ThreadRequestClosed'
        AND json_extract(payload, '$.request') = json_extract(e.payload, '$.request')
    )
`

const deleteBoard = Effect.fnUntraced(function* (sql: Sql, room: RoomId) {
  const [board] = yield* sql<{ readonly objective: ObjectiveId }>`
    SELECT id AS objective FROM board_objectives WHERE room = ${room}
  `

  if (board) {
    const { objective } = board
    const invited = sql`SELECT input_id FROM board_invitations WHERE objective = ${objective}`

    yield* sql`DELETE FROM board_report_receipts WHERE objective = ${objective}`

    yield* sql`DELETE FROM board_reports WHERE objective = ${objective}`

    yield* sql`DELETE FROM board_peer_starts WHERE input_id IN (${invited})`

    yield* sql`DELETE FROM board_dispatches WHERE input_id IN (${invited})`

    for (const table of [
      'board_invitations',
      'board_signals',
      'board_signal_causes',
      'board_waits',
      'board_tasks',
      'board_runs',
      'board_reviewers',
      'board_operations',
    ]) {
      yield* sql`DELETE FROM ${sql(table)} WHERE objective = ${objective}`
    }
  }

  yield* sql`DELETE FROM board_objectives WHERE room = ${room}`

  yield* sql`DELETE FROM board_refunded_rooms WHERE room = ${room}`

  yield* sql`DELETE FROM team_boards WHERE room = ${room}`
})

export const makeTeamEnding = Effect.fnUntraced(function* (
  database: string,
  sql: Sql,
  { changes, signalCommitted }: Pick<ThreadExecution['Service'], 'changes' | 'signalCommitted'>,
  stop: TeamStop['Service']['stop'],
  deliver: Effect.Success<ReturnType<typeof makeBoardReports>>,
  refresh: Effect.Effect<void>,
) {
  const scope = yield* Effect.scope
  const resident = yield* serverDatabase(database)
  const append = eventWriter(sql)

  const closeRequests = Effect.fnUntraced(function* (room: RoomId) {
    for (const { source, request } of yield* unsentRequests(sql, room)) {
      const event = yield* append(source, {
        _tag: 'ThreadRequestClosed',
        request,
        status: 'cancelled',
      })

      yield* sql.afterCommit(
        Effect.sync(() => {
          resident?.notifyHistory(source)

          signalCommitted?.(source, event)

          changes.publish(source, 'Durable')
        }),
      )
    }
  })

  const stopWorking = Effect.fnUntraced(function* (request: Request) {
    const target = yield* sql.withTransaction(confirmTeam(sql, request))
    const working = yield* workingMembers(sql, target.room)

    if (working.length === 0 && (yield* unstartedAgents(sql, target)).length === 0) {
      return target
    }

    const { complete, members } = yield* stop(target)

    const threads = members.flatMap(({ thread, result }) =>
      result === 'Unconfirmed' || result === 'Continued' ? [thread] : [],
    )

    if (threads.length > 0) {
      return yield* new RoomError({ reason: 'Working', threads })
    }

    return complete ? target : yield* unavailable()
  })

  const deliverReports = Effect.fnUntraced(function* (room: RoomId) {
    for (const { deliveryId } of yield* pendingBoardReports(sql, {
      retired: false,
      threads: new Set(),
      rooms: new Set([room]),
      objectives: new Set(),
    })) {
      yield* Effect.ignore(deliver(deliveryId))
    }
  })

  const remove = Effect.fnUntraced(function* (request: Request) {
    const { group, room } = yield* confirmTeam(sql, request)
    const threads = yield* workingMembers(sql, room)

    if (threads.length > 0) {
      return yield* new RoomError({ reason: 'Working', threads })
    }

    const { posts, reports } = yield* teamAudience(sql, { project: request.project, group })

    if (reports > (request.confirmsTeam?.losesReports ?? 0)) {
      return yield* changed()
    }

    yield* closeRequests(room)

    yield* deleteBoard(sql, room)

    return yield* changeThreadGroup(sql, {
      ...request,
      deletesRooms: [{ group, room, sequence: posts }],
    })
  })

  return (request: Request): Effect.Effect<ProjectGroups, RoomFailure> =>
    Effect.gen(function* () {
      const { room } = yield* stopWorking(request)

      yield* deliverReports(room)

      const groups = yield* sql.withTransaction(remove(request))

      changes.publishGroups()

      yield* refresh

      return groups
    }).pipe(Effect.mapError(translate), Effect.forkIn(scope), Effect.flatMap(Fiber.join))
})
