import { expect, test } from 'bun:test'

import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { RoomId } from '@harness/contracts/room'
import { Effect } from 'effect'

import { turn } from './board-expansion.fixture.ts'
import { coordinationAccess } from './board-planning.ts'
import { installBoardSchema } from './board-schema.ts'
import {
  createThread,
  pollUntil,
  reply,
  resultOf,
  run,
  startedInput,
  tagged,
} from './scenario.test-utils.ts'
import { reservedBoard } from './team-board.fixture.ts'
import { openedTeam } from './team-stop.fixture.ts'
import { completed } from './thread-requests.fixture.ts'

const secret = 'case-7731'

const openTeam = Effect.gen(function* () {
  const team = yield* openedTeam
  const { database, group, policy, project, room, source, store, target } = team
  const peer = yield* createThread(database, project)
  const confirmsTeam = { room, readers: [target, source] }

  const privateRun = RunId.make('private')

  yield* store.appendBatch(peer, [
    ...startedInput(InputId.make('private'), privateRun, `Remember ${secret}.`),
    { _tag: 'RunEnded', runId: privateRun },
  ])

  const add = {
    action: 'add',
    project,
    group,
    threads: [peer],
    expectedMemberships: [{ thread: peer, group: null }],
  } as const

  const place = {
    project,
    group,
    anchor: source,
    side: 'Below',
    expectedMemberships: [{ thread: peer, group: null }],
  } as const

  const members =
    team.sql`SELECT thread_id FROM room_members WHERE room = ${room} ORDER BY thread_id`.values

  const leave = (thread: ThreadId) =>
    policy.group({ action: 'remove', project, group, threads: [thread] })

  return { ...team, add, confirmsTeam, leave, members, peer, place }
})

const ids = (threads: ReadonlyArray<ThreadId>) => [...threads].sort().map((id) => [id])

test.each(['group', 'place'] as const)(
  'a confirmed %s by the user admits an existing thread without a task, a start or a slot',
  (path) =>
    run(
      Effect.gen(function* () {
        const { add, confirmsTeam, members, peer, place, policy, source, sql, store, target } =
          yield* openTeam

        const slots = sql`SELECT slots FROM team_boards`.values
        const before = yield* slots
        const history = yield* store.read(peer)

        yield* path === 'group'
          ? policy.group({ ...add, confirmsTeam })
          : policy.place({ ...place, confirmsTeam })

        expect(yield* members).toEqual(ids([source, target, peer]))
        expect(yield* slots).toEqual(before)
        expect(yield* store.read(peer)).toEqual(history)
        expect(yield* sql`SELECT * FROM board_admissions`).toEqual([])
        expect(yield* sql`SELECT * FROM room_unread WHERE thread_id = ${peer}`).toEqual([])
        expect(yield* sql`SELECT owner FROM board_tasks WHERE owner = ${peer}`).toEqual([])
      }),
    ),
)

test('a request without the confirmation is refused with a reason that older clients know', () =>
  run(
    Effect.gen(function* () {
      const team = yield* openTeam
      const { add, members, place, policy, source, target } = team
      const { archives } = (yield* team.server()).catalog
      const refused = { _tag: 'WorkspaceError', reason: 'InvalidSettings' }

      expect(yield* Effect.flip(policy.group(add))).toMatchObject(refused)
      expect(yield* Effect.flip(policy.place(place))).toMatchObject(refused)

      yield* archives.archive(target, 1)

      expect(yield* Effect.flip(archives.checkUnarchive(target))).toMatchObject(refused)

      expect(yield* Effect.flip(archives.unarchive(target))).toMatchObject({ cause: refused })

      expect(yield* members).toEqual(ids([source]))
    }),
  ))

test('a confirmation of other readers or of another room is asked again and admits nobody', () =>
  run(
    Effect.gen(function* () {
      const team = yield* openTeam
      const { add, confirmsTeam, leave, members, peer, place, policy, source, sql, target } = team
      const { archives } = (yield* team.server()).catalog
      const changed = { _tag: 'RoomError', reason: 'Changed' }
      const stale = { ...confirmsTeam, room: RoomId.make('replaced') }

      expect(yield* Effect.flip(policy.group({ ...add, confirmsTeam: stale }))).toMatchObject(
        changed,
      )

      yield* leave(target)

      expect(yield* Effect.flip(policy.group({ ...add, confirmsTeam }))).toMatchObject(changed)
      expect(yield* Effect.flip(policy.place({ ...place, confirmsTeam }))).toMatchObject(changed)

      const current = { ...confirmsTeam, readers: [source] }

      yield* sql`DROP TRIGGER board_membership_join`

      yield* sql`CREATE TRIGGER board_membership_join BEFORE UPDATE ON threads
        BEGIN SELECT RAISE(ABORT, 'The rule of an earlier build'); END`

      yield* installBoardSchema(sql)

      yield* policy.group({ ...add, confirmsTeam: current })

      yield* archives.archive(peer, 1)

      expect(
        yield* Effect.flip(archives.unarchive(peer, { ...current, readers: [source, peer] })),
      ).toMatchObject({ cause: { reason: 'DeletionChanged' } })

      expect(yield* members).toEqual(ids([source]))
      expect(yield* sql`SELECT * FROM board_admissions`).toEqual([])
    }),
  ))

test('a restored member comes back without its attempt, its wait or its role as reviewer', () =>
  run(
    Effect.gen(function* () {
      const team = yield* openTeam
      const { asSource, board, confirmsTeam, members, opened, plan, source, sql, target } = team
      const { archives } = (yield* team.server()).catalog

      const create = {
        _tag: 'Create',
        tasks: [{ title: 'Build', expected: 'Artifact', needs: [] }],
      } as const

      yield* asSource(board.mutate(plan('create'), { action: create }))

      yield* asSource(board.mutate(plan('claim'), { action: { _tag: 'Claim' } }))

      yield* asSource(
        board.planning(plan('guarantee'), {
          action: { _tag: 'Guarantee', criteria: 'It builds', tasks: [] },
        }),
      )

      yield* team.store.append(source, { _tag: 'RunEnded', runId: plan('open').runId })

      yield* sql`
        INSERT INTO board_waits
          (operation, thread_id, run_id, tool_call_id, objective, until, sequence, state)
        VALUES ('wait', ${source}, ${plan('open').runId}, 'wait', ${opened.objective}, 'Help', 900, 'Waiting')
      `

      yield* archives.archive(source, 1)

      yield* archives.unarchive(source, { ...confirmsTeam, readers: [target] })

      expect(yield* members).toEqual(ids([source, target]))

      expect(
        yield* sql`SELECT owner, json_extract(body, '$.state._tag') FROM board_tasks`.values,
      ).toEqual([[source, 'Suspended']])

      expect(yield* sql`SELECT reviewer FROM board_reviewers`.values).toEqual([[null]])
      expect(yield* sql`SELECT state FROM board_waits`.values).toEqual([['Cancelled']])
    }),
  ))

test('a run of the user that leaves and comes back still has the tools of the Board it can use', () =>
  run(
    Effect.gen(function* () {
      const team = yield* openTeam
      const { asSource, board, confirmsTeam, group, leave, plan, policy, project, source } = team
      const { coordination } = yield* team.serve()
      const tools = coordination.allowed(source)

      const create = {
        _tag: 'Create',
        tasks: [{ title: 'Build', expected: 'Artifact', needs: [] }],
      }

      yield* asSource(board.planning(plan('create'), { action: create }))

      yield* leave(source)

      expect(yield* tools).toBe('Requests')

      yield* policy.group({
        action: 'add',
        project,
        group,
        threads: [source],
        expectedMemberships: [{ thread: source, group: null }],
        confirmsTeam: { ...confirmsTeam, readers: [team.target] },
      })

      expect(yield* asSource(board.read(plan('read')))).toMatchObject({
        tasks: [{ title: 'Build' }],
      })

      expect(yield* tools).toBe('Board')
    }),
  ))

test('an invited run that the user took over has the tools again when its thread returns', () =>
  run(
    Effect.gen(function* () {
      const team = yield* reservedBoard
      const { accept, asTarget, board, group, policy, project, review, room } = team
      const { source, sql, store, target } = team
      const { runId } = review('read')

      yield* accept()

      yield* store.appendBatch(target, startedInput(InputId.make('dm'), runId))

      yield* policy.group({ action: 'remove', project, group, threads: [target] })

      yield* policy.group({
        action: 'add',
        project,
        group,
        threads: [target],
        expectedMemberships: [{ thread: target, group: null }],
        confirmsTeam: { room, readers: [source] },
      })

      expect(yield* asTarget(board.read(review('read')))).toMatchObject({ tasks: [] })
      expect(yield* coordinationAccess(sql, true)(target)).toBe('Board')
    }),
  ))

test('no tool of an agent adds a thread to the group, deletes it or repeats the confirmation', () =>
  run(
    Effect.gen(function* () {
      const team = yield* openTeam
      const { confirmsTeam, group, members, peer, policy, serve, source, sql, store, target } = team
      const { project: _project, ...edit } = team.add
      const ungroup = { action: 'ungroup', group, threads: [source, target] }

      const { execution } = yield* serve(
        new Map([
          [
            target,
            [
              turn('group_threads', 'plain', edit),
              turn('group_threads', 'confirmed', { ...edit, confirmsTeam }),
              turn('group_threads', 'ungroup', ungroup),
              turn('group_threads', 'ungroup-confirmed', { ...ungroup, confirmsTeam }),
              turn('start_thread', 'start', { task: 'Read the Board', checkout: 'current', group }),
              reply('Refused.'),
            ],
          ],
        ]),
      )

      yield* execution.submit({
        id: target,
        inputId: InputId.make('try'),
        text: 'Change the group.',
      })

      const events = yield* pollUntil(
        store.read(target),
        (history) => tagged(history, 'RunEnded').length > 0,
      )

      expect(
        tagged(events, 'ToolCallFinished').map(
          ({ toolCallId, outcome }) => `${toolCallId}: ${outcome._tag}`,
        ),
      ).toEqual([
        'plain: Failed',
        'confirmed: Failed',
        'ungroup: Failed',
        'ungroup-confirmed: Failed',
        'start: Failed',
      ])

      expect(yield* Effect.result(policy.started(target, peer))).toMatchObject({ _tag: 'Failure' })
      expect(yield* members).toEqual(ids([source, target]))
      expect(yield* sql`SELECT count(*) FROM team_boards`.values).toEqual([[1]])
    }),
  ))

test('an added thread reads the Board, and its own conversation stays out of every shared surface', () =>
  run(
    Effect.gen(function* () {
      const team = yield* openTeam
      const { add, asSource, board, confirmsTeam, peer, plan, policy, serve, sql } = team

      yield* asSource(
        board.mutate(plan('create'), {
          action: {
            _tag: 'Create',
            tasks: [{ title: 'Earlier work', expected: 'Artifact', needs: [] }],
          },
        }),
      )

      yield* policy.group({ ...add, confirmsTeam })

      const { execution, provider } = yield* serve(
        new Map([
          [peer, [turn('board', 'read', {}), reply('Read.')]],
          [team.target, [turn('board', 'read', {}), reply('Read.')]],
        ]),
      )

      expect(provider.requests).toEqual([])

      for (const id of [peer, team.target]) {
        yield* execution.submit({ id, inputId: InputId.make('ask-' + id), text: 'Read the Board.' })

        yield* pollUntil(team.store.read(id), (events) =>
          tagged(events, 'ToolCallFinished').some(({ toolCallId }) => toolCallId === 'read'),
        )
      }

      const reads = yield* pollUntil(
        Effect.sync(() => provider.requests.filter((request) => resultOf(request, 'read'))),
        (found) => found.length === 2,
      )

      expect(reads.map((request) => completed(request, 'read'))).toEqual([
        expect.stringContaining('Earlier work'),
        expect.stringContaining('Earlier work'),
      ])

      const [, other] = reads.toSorted((left) => (left.threadId === peer ? -1 : 1))

      expect(JSON.stringify(other)).not.toContain(secret)

      const shared = yield* sql`
        SELECT body AS text FROM board_tasks UNION ALL SELECT text FROM room_posts
      `

      expect(JSON.stringify(shared)).not.toContain(secret)
    }),
  ))
