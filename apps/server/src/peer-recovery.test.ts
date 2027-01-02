import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { InputId, RunId } from '@harness/contracts/ids'
import type { PeerAdmission } from '@harness/thread-runtime/thread-runtime'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option, Schema } from 'effect'

import { post } from './board-consent.fixture.ts'
import { makeCoordinationOperations } from './coordination-operations.ts'
import { git } from './git-checkout.ts'
import { authorizePeer } from './peer-admission.ts'
import {
  approvedStart,
  leaveGroup,
  recoveredStart,
  reserveStart,
  saveStart,
} from './peer-recovery.fixture.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import { run, tagged, startedInput } from './scenario.test-utils.ts'
import { privateReference } from './team-board.fixture.ts'
import { ThreadArchive } from './thread-archive.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { ThreadOrganization } from './thread-organization.ts'
import { ended, userStops } from './thread-requests.events.fixture.ts'
import { names, requestServer, conversation } from './thread-requests.fixture.ts'
import { commit } from './worktree-placement.fixture.ts'

type Team = Effect.Success<ReturnType<typeof approvedStart>>

const changes = [
  { name: 'the last post', change: (team: Team) => post(team, 'A private finding in the Room') },
  {
    name: 'the roster',
    change: ({ sql, target }: Team) => sql`UPDATE threads SET archived_at=123 WHERE id=${target}`,
  },
  {
    name: 'another Board revision',
    change: ({ sql }: Team) => sql`UPDATE team_boards SET revision = revision + 1`,
  },
  {
    name: 'the objective revision',
    change: ({ sql }: Team) => sql`UPDATE board_objectives SET revision=revision+1`,
  },
]

test('a batch planned before another change of the Board still starts', () =>
  run(
    Effect.gen(function* () {
      const { sql, source, store, confirm } = yield* approvedStart()

      yield* sql`UPDATE board_objectives SET revision=revision+1`

      expect(yield* confirm()).toMatchObject({ _tag: 'Saved', receipt: { revision: 3 } })
      expect(tagged(yield* store.read(source), 'ThreadRequested')).toHaveLength(1)
      expect(yield* sql`SELECT count(*) FROM board_invitations`.values).toEqual([[1]])
    }),
  ))

test.each(changes)('a change to $name does not hold back a saved start', ({ change }) =>
  run(
    Effect.gen(function* () {
      const team = yield* reserveStart()
      const { request } = team

      yield* change(team)

      const { origin, peer } = yield* recoveredStart(team)

      expect(tagged(origin, 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'completed' },
      ])

      expect(tagged(peer, 'InputAccepted')).toMatchObject([{ inputId: request }])
    }),
  ),
)

test('a saved start still happens when the user stops the agent that asked for it', () =>
  run(
    Effect.gen(function* () {
      const team = yield* saveStart(yield* approvedStart(), userStops)
      const { origin, peer } = yield* recoveredStart(team)

      expect(tagged(origin, 'ThreadRequestClosed')).toMatchObject([
        { request: team.request, status: 'completed' },
      ])

      expect(tagged(peer, 'RunEnded')).toHaveLength(1)
    }),
  ))

test('a saved start is withdrawn when the agent that asked for it leaves the group', () =>
  run(
    Effect.gen(function* () {
      const team = yield* reserveStart().pipe(Effect.tap(leaveGroup))
      const { sql, request } = team
      const { origin, peer, provider } = yield* recoveredStart(team)

      expect(tagged(origin, 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'unavailable' },
      ])

      expect(provider.requests).toHaveLength(0)
      expect(peer).toEqual([])

      expect(yield* sql`SELECT count(*) FROM threads WHERE origin_input=${request}`.values).toEqual(
        [[0]],
      )

      expect(yield* sql`SELECT count(*) FROM agent_thread_starts`.values).toEqual([[0]])
    }),
  ))

test('recovery reuses the private reservation without forwarding the DM or inheriting Full', () =>
  run(
    Effect.gen(function* () {
      const team = yield* reserveStart()
      const { request, source, sql, create, peer: target } = team
      const { origin, peer, provider } = yield* recoveredStart(team)

      expect(tagged(origin, 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'completed' },
      ])

      expect(tagged(peer, 'InputQueued')).toMatchObject([
        { text: create.text, origin: { thread: source, kind: 'Request' } },
      ])

      expect(tagged(peer, 'InputAccepted')).toHaveLength(1)
      expect(provider.requests).toHaveLength(1)

      const first = provider.requestAt(0)

      expect(first.threadId).toBe(target)
      expect(JSON.stringify(first.messages)).not.toContain(privateReference)
      expect(names(first)).toContain('work_board')
      expect(names(first)).not.toContain('start_peers')
      expect(names(first)).not.toContain('start_thread')
      expect(JSON.stringify(origin)).not.toContain('My private notes')

      const again = yield* recoveredStart(team)

      expect(again.provider.requests).toHaveLength(0)
      expect(again.origin).toEqual(origin)
      expect(again.peer).toEqual(peer)
      expect(yield* sql`SELECT state FROM board_peer_starts`.values).toEqual([['Joined']])
    }),
  ))

test.each([
  { exists: true, status: 'completed', count: 1 },
  { exists: false, status: 'failed', count: 0 },
])(
  'an approved worktree start reaches a terminal receipt (base present: $exists)',
  ({ exists, status, count }) =>
    run(
      Effect.gen(function* () {
        const team = yield* reserveStart(true)
        const { project, request, sql } = team

        yield* git(project, ['init', '--initial-branch=main'])

        if (exists) {
          yield* git(project, [...commit, '--allow-empty', '-m', 'Base'])
        }

        const { origin, provider } = yield* recoveredStart(team)

        expect(tagged(origin, 'ThreadRequestClosed')).toMatchObject([{ request, status }])

        expect(provider.requests).toHaveLength(count)

        expect(
          yield* sql`SELECT count(*) FROM threads WHERE origin_input=${request}`.values,
        ).toEqual([[count]])

        expect(yield* git(project, ['branch', '--show-current'])).toBe('main')
      }),
    ),
)

const placed = Effect.gen(function* () {
  const approved = yield* approvedStart()
  const { creation } = yield* approved.server()
  const team = yield* saveStart(approved)
  const { source, peer, create, admission, intent } = team

  yield* creation.placeAgent(peer, create, intent.title, source, undefined, admission)

  return team
})

test('restart after the join resumes its own first input once without consulting the old roster', () =>
  run(
    Effect.gen(function* () {
      const team = yield* placed

      yield* post(team, 'After joining')

      const { provider, origin } = yield* recoveredStart(team)

      expect(provider.requests).toHaveLength(1)
      expect(tagged(origin, 'ThreadRequestClosed')).toMatchObject([{ status: 'completed' }])
      expect(yield* team.sql`SELECT count(*) FROM coordination_starts`.values).toEqual([[1]])
    }),
  ))

test('a change to the settings of a joined agent retires the invitation that it did not accept', () =>
  run(
    Effect.gen(function* () {
      const team = yield* placed
      const { peer, sql } = team

      yield* sql`UPDATE threads SET thinking='high' WHERE id=${peer}`

      const result = yield* recoveredStart(team)

      expect(tagged(result.origin, 'ThreadRequestClosed')).toMatchObject([
        { status: 'unavailable' },
      ])

      expect(result.provider.requests).toHaveLength(0)
      expect(tagged(result.peer, 'InputQueued')).toEqual([])
    }),
  ))

test('a message that the user sends to a joined agent first does not cancel its invitation', () =>
  run(
    Effect.gen(function* () {
      const team = yield* placed
      const { peer, store, request } = team
      const runId = RunId.make('own-work')
      const message = InputId.make('private-work')

      yield* store.appendBatch(peer, [...startedInput(message, runId), ended(runId)])

      const result = yield* recoveredStart(team)

      expect(tagged(result.origin, 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'completed' },
      ])

      expect(tagged(result.peer, 'InputAccepted').map(({ inputId }) => inputId)).toEqual([
        message,
        request,
      ])
    }),
  ))

test('a fresh approval cannot bypass capacity and a saved retry does not spend it twice', () =>
  run(
    Effect.gen(function* () {
      const { confirm, source, store, sql } = yield* approvedStart()

      expect(yield* Effect.flip(confirm(false))).toMatchObject({ reason: 'Limit' })
      expect(tagged(yield* store.read(source), 'ThreadRequested')).toHaveLength(0)
      expect(yield* sql`SELECT revision FROM board_objectives`.values).toEqual([[1]])

      const saved = yield* confirm()

      expect(saved._tag).toBe('Saved')
      expect(yield* confirm(false)).toEqual(saved)
      expect(tagged(yield* store.read(source), 'ThreadRequested')).toHaveLength(1)
    }),
  ))

test('a forged start cannot borrow a saved invitation to create a different checkout or target', () =>
  run(
    Effect.gen(function* () {
      const { source, sql, intent, create, target } = yield* reserveStart()
      const changed = { ...create, checkout: { _tag: 'NewWorktree' as const, base: 'main' } }
      const other = { ...intent, create: changed }

      expect(yield* authorizePeer(sql, { source, intent })).toBe(false)

      expect(yield* Effect.flip(authorizePeer(sql, { source, intent: other }))).toMatchObject({
        reason: 'Unauthorized',
      })

      expect(
        yield* Effect.flip(authorizePeer(sql, { source, intent: { ...intent, target } })),
      ).toMatchObject({ reason: 'Unauthorized' })
    }),
  ))

test('an agent whose inviter leaves the group while it is being created does not join', () =>
  run(
    Effect.gen(function* () {
      const approved = yield* approvedStart()
      const { creation, catalog } = yield* approved.server()
      const team = yield* saveStart(approved)
      const { sql, source, peer, admission, intent, create } = team
      const stageLog: Array<string> = []

      const recheck: PeerAdmission = (writer, stage) =>
        Effect.gen(function* () {
          stageLog.push(stage)

          if (stage === 'Insert') {
            yield* Effect.orDie(leaveGroup({ sql: writer, source }))
          }

          return yield* admission(writer, stage)
        })

      const result = yield* Effect.result(
        creation.placeAgent(peer, create, intent.title, source, undefined, recheck),
      )

      expect(stageLog.at(-1)).toBe('Insert')
      expect(result._tag).toBe('Failure')
      expect(yield* catalog.find(peer)).toEqual(Option.none())
      expect(yield* sql`SELECT state FROM board_peer_starts`.values).toEqual([['Reserved']])
      expect(yield* sql`SELECT count(*) FROM coordination_starts`.values).toEqual([[0]])
    }),
  ))

test('a restarted remote peer reuses the committed worktree without a second fetch', () =>
  run(
    Effect.gen(function* () {
      const approved = yield* approvedStart(true, true)
      const { project, directory, database } = approved

      yield* git(project, ['init', '--initial-branch=main'])

      yield* git(project, [...commit, '--allow-empty', '-m', 'Base'])

      yield* git(project, ['remote', 'add', 'origin', project])

      yield* git(project, ['update-ref', 'refs/remotes/origin/main', 'main'])

      const { creation, execution } = yield* requestServer(
        database,
        directory,
        conversation(new Map()),
        () => join(directory, 'checkouts'),
      )

      const team = yield* saveStart(approved)
      const { source, peer, create, admission, intent, sql, store, policy } = team

      const base = yield* creation.fetchAgentBase(peer, create)

      yield* creation.placeAgent(
        peer,
        create,
        intent.title,
        source,
        Effect.succeed(base),
        admission,
      )

      const { prefetch } = makeRequestDelivery(store, policy, {
        ...execution,
        place: creation.placeAgent,
        invitationReader: sql,
        fetchBase: () => Effect.die('A committed peer must not fetch twice'),
      })

      const retry = trackRequest(source, project, intent, true)

      yield* prefetch(retry)

      expect(retry.base).toEqual(expect.objectContaining({ value: Option.none() }))

      yield* git(project, ['remote', 'remove', 'origin'])

      const result = yield* recoveredStart(team)

      expect(tagged(result.origin, 'ThreadRequestClosed')).toMatchObject([{ status: 'completed' }])
      expect(tagged(result.peer, 'InputAccepted')).toHaveLength(1)
      expect(yield* sql`SELECT count(*) FROM coordination_starts`.values).toEqual([[1]])
    }),
  ))

test('thread_status keeps unplaced peer starts saved until the first input is queued', () =>
  run(
    Effect.gen(function* () {
      const { database, source, peer, request } = yield* reserveStart()

      const execute = makeCoordinationOperations(
        database,
        yield* makeThreadAuthority,
        yield* Effect.provide(ThreadOrganization, ThreadOrganization.readOnly),
        yield* Effect.provide(ThreadArchive, ThreadArchive.readOnly),
        makeThreadChanges(),
      )

      const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

      expect(decode(yield* execute(source, 'thread_status', { threads: [peer] }))).toMatchObject({
        threads: [{ id: peer, requests: [{ request, status: 'saved' }] }],
      })
    }),
  ))
