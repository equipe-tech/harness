import { expect, test } from 'bun:test'

import { savedWaits } from '@harness/agent-loop/background-waits'
import { InputId, RunId } from '@harness/contracts/ids'
import { Deferred, Effect } from 'effect'

import { hold } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { readyReport } from './board-report.fixture.ts'
import { createThread, pollUntil, run, startedInput, tagged } from './scenario.test-utils.ts'
import { makeTeamEnding } from './team-ending.ts'
import { openedTeam, waitingTeam } from './team-stop.fixture.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { ended, sent } from './thread-requests.events.fixture.ts'
import { unavailable } from './workspace-unavailable.ts'

const boardTables = [
  'team_boards',
  'board_objectives',
  'board_runs',
  'board_reviewers',
  'board_invitations',
  'board_dispatches',
  'board_peer_starts',
  'board_tasks',
  'board_operations',
  'board_stops',
  'board_waits',
  'board_signals',
  'board_signal_causes',
  'board_reports',
  'board_report_receipts',
  'board_refunded_rooms',
  'board_admissions',
  'rooms',
  'room_members',
  'room_posts',
  'room_unread',
]

type Team = Effect.Success<typeof openedTeam>

type Group = Pick<Team, 'group' | 'project' | 'room' | 'source' | 'sql' | 'target'>

const endingOf = ({ group, project, room, source, sql, target }: Group) => {
  const request = {
    action: 'ungroup',
    project,
    group,
    name: 'Build',
    threads: [source, target],
    confirmsTeam: { room, readers: [source, target] },
  } as const

  const left = Effect.gen(function* () {
    const found: Record<string, number> = {}

    for (const table of boardTables) {
      const [row] = yield* sql<{
        readonly count: number
      }>`SELECT count(*) AS count FROM ${sql(table)}`

      if (row?.count) {
        found[table] = row.count
      }
    }

    return found
  })

  const groups = sql`SELECT DISTINCT thread_group IS NULL FROM threads`.values

  return { request, left, groups }
}

test('a confirmed deletion of an idle group keeps the threads and their messages and leaves nothing else', () =>
  run(
    Effect.gen(function* () {
      const team = yield* openedTeam
      const { asSource, board, plan, save, serve, source, store, target } = team
      const { groups, left, request } = endingOf(team)

      yield* asSource(
        board.mutate(plan('create'), {
          action: { _tag: 'Create', tasks: [{ title: 'Build', expected: 'Artifact', needs: [] }] },
        }),
      )

      yield* store.append(source, ended(plan('open').runId))

      const { provider, rooms, teamStop } = yield* serve()

      const audience = yield* rooms.audience(request)
      const histories = yield* Effect.all([store.read(source), store.read(target)])

      expect(audience).toMatchObject({ room: team.room, openTasks: 1, posts: 0, reports: 0 })

      yield* save('Later post')

      const before = yield* store.read(target)

      yield* teamStop.end(request)

      expect(yield* left).toEqual({})
      expect(yield* groups).toEqual([[1]])
      expect(yield* store.read(source)).toEqual(histories[0])
      expect(yield* store.read(target)).toEqual(before)
      expect(rooms.summaries).toEqual([])
      expect(provider.requests).toEqual([])
    }),
  ))

test('the deletion stops a member that works and one that waits before it removes the group', () =>
  run(
    Effect.gen(function* () {
      const team = yield* waitingTeam
      const { pass, serve, source, sql, store, target } = team
      const { left, request } = endingOf(team)
      const entered = yield* Deferred.make<void>()

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { execution, teamStop } = yield* serve(new Map([[target, [() => hold(entered)]]]))

          yield* execution.submit({ id: target, inputId: InputId.make('work'), text: 'Work.' })

          yield* Deferred.await(entered)

          yield* teamStop.end(request)

          expect(execution.agentBusy(target)).toBe(false)
        }),
      )

      expect(yield* left).toEqual({})

      for (const id of [source, target]) {
        expect(tagged(yield* store.read(id), 'RunCancelled')).toHaveLength(1)
      }

      yield* pass(source, 901)

      const { provider } = yield* serve()

      yield* pollUntil(savedWaits(sql).read(source), (waits) => waits.length === 0)

      expect(provider.requests).toEqual([])
    }),
  ))

test('a member that would resume later is stopped first, so nothing wakes it after the deletion', () =>
  run(
    Effect.gen(function* () {
      const team = yield* openedTeam
      const { plan, serve, source, sql, store } = team
      const { left, request } = endingOf(team)

      const paused = yield* store.append(source, {
        _tag: 'RunPaused',
        runId: plan('open').runId,
        reason: 'UsageLimitReached',
        message: 'Limited.',
      })

      const job = JSON.stringify({ stopSequence: paused.sequence })

      yield* sql`INSERT INTO thread_quota_resumes (thread_id, job) VALUES (${source}, ${job})`

      const { teamStop } = yield* serve()

      yield* teamStop.end(request)

      expect(yield* left).toEqual({})
      expect(tagged(yield* store.read(source), 'RunCancelled')).toHaveLength(1)
    }),
  ))

test('a member whose stop is not confirmed keeps the whole group and is named', () =>
  run(
    Effect.gen(function* () {
      const team = yield* waitingTeam
      const { serve, sql, target } = team
      const { left, request } = endingOf(team)

      yield* sql`
        CREATE TRIGGER refused_stop BEFORE INSERT ON thread_events
        WHEN NEW.thread_id = ${sql.literal(`'${target}'`)}
          AND json_extract(NEW.payload, '$._tag') = 'RunCancelled'
        BEGIN SELECT RAISE(ABORT, 'The stop could not be saved'); END
      `

      const before = yield* left
      const { teamStop } = yield* serve()

      expect(yield* Effect.flip(teamStop.end(request))).toMatchObject({
        _tag: 'RoomError',
        reason: 'Working',
        threads: [target],
      })

      expect(yield* left).toEqual({ ...before, board_stops: 2 })

      yield* sql`DROP TRIGGER refused_stop`

      yield* teamStop.end(request)

      expect(yield* left).toEqual({})
    }),
  ))

test('a deletion that fails halfway keeps the group stopped and whole through a restart', () =>
  run(
    Effect.gen(function* () {
      const team = yield* waitingTeam
      const { pass, serve, source, sql, target } = team
      const { groups, left, request } = endingOf(team)

      yield* sql`
        CREATE TRIGGER failed_deletion BEFORE DELETE ON rooms
        BEGIN SELECT RAISE(ABORT, 'The server went away'); END
      `

      const before = yield* left

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { teamStop } = yield* serve()

          expect(yield* Effect.flip(teamStop.end(request))).toMatchObject({ reason: 'Unavailable' })
        }),
      )

      expect(yield* left).toEqual({ ...before, board_stops: 2 })
      expect(yield* groups).toEqual([[0]])

      yield* sql`DROP TRIGGER failed_deletion`

      yield* pass(source, 901)

      yield* pass(target, 902)

      const { provider, teamStop } = yield* serve()

      yield* pollUntil(savedWaits(sql).read(source), (waits) => waits.length === 0)

      yield* teamStop.end(request)

      expect(yield* left).toEqual({})
      expect(provider.requests).toEqual([])
    }),
  ))

const unserved = (
  { database, sql, teamStop }: Pick<Team, 'database' | 'sql' | 'teamStop'>,
  stopMember: Parameters<Team['teamStop']>[0] = () => Effect.succeed('AlreadyStopped'),
) =>
  makeTeamEnding(
    database,
    sql,
    { changes: makeThreadChanges() },
    () => Effect.flatten(teamStop(stopMember)).pipe(Effect.scoped),
    () => Effect.succeed(undefined),
    Effect.void,
  )

test('a member that looks idle still keeps the group when its stop was not confirmed', () =>
  run(
    Effect.gen(function* () {
      const team = yield* openedTeam
      const { early, plan, source, startPeer, store, target } = team
      const { left, request } = endingOf(team)

      yield* startPeer(early)

      yield* store.append(source, ended(plan('open').runId))

      const end = yield* unserved(team, () => Effect.fail(unavailable()))

      expect(yield* Effect.flip(end(request))).toMatchObject({
        reason: 'Working',
        threads: [source, target].sort(),
      })

      expect(yield* left).toMatchObject({ team_boards: 1, rooms: 1, room_members: 2 })
    }),
  ))

test('approved agents and saved requests that did not start stay without effect after the deletion', () =>
  run(
    Effect.gen(function* () {
      const team = yield* openedTeam
      const { database, early, plan, project, serve, source, sql, startPeer, store, target } = team
      const { left, request } = endingOf(team)
      const outsider = yield* createThread(database, project)
      const asking = RunId.make('asking')

      yield* startPeer(early)

      yield* store.append(source, ended(plan('open').runId))

      yield* store.appendBatch(outsider, [
        ...startedInput(InputId.make('ask'), asking),
        sent(asking, target, 'help', false),
        ended(asking),
      ])

      const end = yield* unserved(team)

      yield* end(request)

      expect(yield* left).toEqual({})

      const { provider } = yield* serve()

      const closed = yield* pollUntil(
        store.read(source),
        (events) => tagged(events, 'ThreadRequestClosed').length > 0,
      )

      expect(tagged(closed, 'ThreadRequestClosed')).toMatchObject([{ status: 'unavailable' }])

      expect(tagged(yield* store.read(outsider), 'ThreadRequestClosed')).toMatchObject([
        { request: 'help', status: 'cancelled' },
      ])

      expect(yield* store.read(target)).toEqual([])
      expect(yield* sql`SELECT id FROM threads WHERE id = ${early}`).toEqual([])
      expect(yield* sql`SELECT id FROM agent_thread_starts WHERE id = ${early}`).toEqual([])
      expect(provider.requests).toEqual([])
    }),
  ))

const stopped = () => Effect.succeed({ members: [], complete: true })

const reportedTeam = Effect.gen(function* () {
  const team = yield* readyReport
  const { deliver } = yield* team.seal('The import works.')

  const end = yield* makeTeamEnding(
    team.database,
    team.sql,
    { changes: makeThreadChanges() },
    stopped,
    () => deliver,
    Effect.void,
  )

  return { ...team, ...endingOf(team), end }
})

test('a pending report reaches the conversation of its reviewer before the Board goes away', () =>
  run(
    Effect.gen(function* () {
      const { end, left, request, source, store } = yield* reportedTeam

      yield* end(request)

      expect(yield* left).toEqual({})

      expect(tagged(yield* store.read(source), 'BoardReportDelivered')).toMatchObject([
        { text: 'The import works.' },
      ])
    }),
  ))

test('a report that cannot be delivered is only deleted after the user confirms that loss', () =>
  run(
    Effect.gen(function* () {
      const { end, left, request, source, sql, store } = yield* reportedTeam

      yield* sql`INSERT INTO workspace_settings (name, value) VALUES ('coordination', 'false')`

      const before = yield* left

      expect(yield* Effect.flip(end(request))).toMatchObject({ reason: 'Changed' })
      expect(yield* left).toEqual(before)

      yield* end({ ...request, confirmsTeam: { ...request.confirmsTeam, losesReports: 1 } })

      expect(yield* left).toEqual({})
      expect(tagged(yield* store.read(source), 'BoardReportDelivered')).toEqual([])
    }),
  ))

test('a stale or missing confirmation stops nobody and keeps the group', () =>
  run(
    Effect.gen(function* () {
      const team = yield* waitingTeam
      const { database, group, policy, project, room, serve, source, store, target } = team
      const { left, request } = endingOf(team)
      const before = yield* left
      const { teamStop } = yield* serve()
      const { confirmsTeam: _confirmed, ...unconfirmed } = request

      expect(yield* Effect.flip(policy.group(unconfirmed))).toMatchObject({
        reason: 'InvalidSettings',
      })

      const peer = yield* createThread(database, project)

      yield* policy.group({
        action: 'add',
        project,
        group,
        threads: [peer],
        expectedGroup: null,
        confirmsTeam: { room, readers: [source, target] },
      })

      for (const threads of [request.threads, [source, target, peer]]) {
        expect(yield* Effect.flip(teamStop.end({ ...request, threads }))).toMatchObject({
          _tag: 'RoomError',
          reason: 'Changed',
        })
      }

      expect(yield* left).toEqual({ ...before, room_members: 3 })

      for (const id of [source, target]) {
        expect(tagged(yield* store.read(id), 'RunCancelled')).toEqual([])
      }
    }),
  ))
