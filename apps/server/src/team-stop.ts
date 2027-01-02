import { deliverySettlement } from '@harness/agent-loop/thread-store'
import type { StoppedMember, StoppedTeam, StopTeam } from '@harness/contracts/board-view'
import type { GroupThreads, ProjectGroups } from '@harness/contracts/coordination'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import { RoomError } from '@harness/contracts/room'
import type { RoomFailure } from '@harness/contracts/room'
import { Context, Effect, Fiber, Layer, Option, Schedule } from 'effect'
import type { Scope } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { ThreadExecution } from './thread-execution.ts'
import { readOnly, unavailable } from './workspace-unavailable.ts'

type Sql = SqlClient.SqlClient

const off = () => Effect.fail(new RoomError({ reason: 'Off' }))

export class TeamStop extends Context.Service<
  TeamStop,
  {
    readonly stop: (request: StopTeam) => Effect.Effect<StoppedTeam, RoomFailure>
    readonly end: (request: typeof GroupThreads.Type) => Effect.Effect<ProjectGroups, RoomFailure>
  }
>()('@harness/server/TeamStop') {
  static readonly readOnly = Layer.succeed(TeamStop, { stop: readOnly, end: readOnly })

  static readonly off = TeamStop.of({ stop: off, end: off })
}

type Member = Pick<StoppedMember, 'thread' | 'title'> & { readonly since: number }

type Unstarted = Pick<StoppedMember, 'thread' | 'title'> & {
  readonly request: InputId
  readonly source: ThreadId
}

const members = (sql: Sql, { room, member }: StopTeam) => sql<Member>`
  SELECT t.id AS thread, t.title,
    (SELECT COALESCE(MAX(sequence), 0) FROM thread_events WHERE thread_id = t.id) AS since
  FROM threads t
  WHERE t.id IN (SELECT thread_id FROM room_members WHERE room = ${room}) ${member ? sql`AND t.id = ${member}` : sql``}
  ORDER BY t.id
`

export const unstartedAgents = (sql: Sql, { room, member }: StopTeam) => sql<Unstarted>`
  SELECT i.input_id AS request, i.thread_id AS thread, i.source,
    COALESCE(t.title, json_extract(intent.payload, '$.title')) AS title
  FROM board_invitations i JOIN board_objectives o ON o.id = i.objective
  JOIN board_dispatches d ON d.input_id = i.input_id
  JOIN thread_events intent ON intent.thread_id = i.source AND intent.sequence = d.source_sequence
  LEFT JOIN threads t ON t.id = i.thread_id
  WHERE o.room = ${room} AND i.retired = 0 ${member ? sql`AND i.thread_id = ${member}` : sql``}
    AND NOT EXISTS (
      SELECT 1 FROM board_runs WHERE thread_id = i.thread_id AND input_id = i.input_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM thread_events
      WHERE thread_id = i.source AND sequence > d.source_sequence AND ${deliverySettlement(sql)}
        AND json_extract(payload, '$._tag') = 'ThreadRequestClosed'
        AND json_extract(payload, '$.request') = i.input_id
    )
`

const retireUnstarted = Effect.fnUntraced(function* (sql: Sql, request: StopTeam) {
  const found = yield* unstartedAgents(sql, request)

  if (found.length > 0) {
    yield* sql`
      UPDATE board_invitations SET retired = 1
      WHERE input_id IN ${sql.in(found.map((entry) => entry.request))}
    `
  }

  return found
})

const retryRead = <A, E>(work: Effect.Effect<A, E>) =>
  work.pipe(
    Effect.retry({ times: 3, schedule: Schedule.exponential('100 millis') }),
    Effect.mapError(unavailable),
  )

const checkBoard = Effect.fnUntraced(function* (sql: Sql, { project, group, room }: StopTeam) {
  const boards = yield* sql`
    SELECT 1 FROM team_boards WHERE room = ${room} AND project = ${project} AND group_id = ${group}
      AND NOT EXISTS (SELECT 1 FROM projects WHERE path = ${project} AND removed_at IS NOT NULL)
  `.pipe(Effect.mapError(unavailable))

  return boards.length > 0 ? undefined : yield* off()
})

export const makeTeamStop = (
  sql: Sql,
  { changes, stopMember }: Pick<ThreadExecution['Service'], 'changes' | 'stopMember'>,
): Effect.Effect<Pick<TeamStop['Service'], 'stop'>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope

    const detached = <A, E>(work: Effect.Effect<A, E>) =>
      Effect.flatMap(Effect.forkIn(work, scope), Fiber.join)

    const confirm = ({ thread, title, since }: Member) =>
      detached(stopMember(thread, since)).pipe(
        Effect.timeoutOrElse({
          duration: '15 seconds',
          orElse: () => Effect.fail(unavailable()),
        }),
        Effect.catchCause((cause) =>
          Effect.as(
            Effect.logWarning('Could not confirm that a team member stopped.', { thread, cause }),
            'Unconfirmed' as const,
          ),
        ),
        Effect.map((result): StoppedMember => ({ thread, title, result })),
      )

    const withdraw = Effect.fnUntraced(function* (request: StopTeam) {
      const found = yield* sql
        .withTransaction(retireUnstarted(sql, request))
        .pipe(Effect.mapError(unavailable))

      for (const source of new Set(found.map((entry) => entry.source))) {
        changes.publish(source, 'Durable')
      }

      if (found.length > 0) {
        changes.recheckBoard({ room: request.room })
      }

      return found
    })

    const stopMembers = Effect.fnUntraced(function* (request: StopTeam) {
      const current = members(sql, request).pipe(retryRead)
      const initial = yield* current
      const before = new Map(initial.map(({ thread, since }) => [thread, since]))
      const stopped = new Map<ThreadId, StoppedMember>()
      const attempted = new Set<ThreadId>()
      let complete = true
      let changed = true

      while (changed && complete) {
        const withdrawn = yield* Effect.option(retryRead(withdraw(request)))
        const found = yield* Effect.option(current)

        complete = Option.isSome(withdrawn) && Option.isSome(found)

        const agents = Option.getOrElse(withdrawn, () => [])

        for (const { thread, title } of agents) {
          if (!attempted.has(thread)) {
            stopped.set(thread, { thread, title, result: 'Stopped' })
          }
        }

        const next = Option.getOrElse(found, () => initial).filter(
          ({ thread }) => !attempted.has(thread),
        )

        const results = yield* Effect.forEach(
          next,
          (member) => confirm({ ...member, since: before.get(member.thread) ?? 0 }),
          { concurrency: 'unbounded' },
        )

        for (const result of results) {
          attempted.add(result.thread)

          stopped.set(result.thread, result)
        }

        changed = agents.length > 0 || next.length > 0
      }

      return { members: Array.from(stopped.values()), complete }
    })

    const stopTeam = Effect.fnUntraced(function* (request: StopTeam) {
      yield* checkBoard(sql, request)

      const answer = yield* stopMembers(request)

      return request.member && answer.complete && !answer.members.length
        ? yield* new RoomError({ reason: 'NotMember' })
        : answer
    })

    return { stop: (request) => detached(stopTeam(request)) }
  })
