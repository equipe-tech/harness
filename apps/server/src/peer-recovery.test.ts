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
import { approvedStart, recoveredStart, reserveStart, saveStart } from './peer-recovery.fixture.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import { run, tagged, startedInput } from './scenario.test-utils.ts'
import { privateReference } from './team-board.fixture.ts'
import { ThreadArchive } from './thread-archive.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { ThreadOrganization } from './thread-organization.ts'
import { ended } from './thread-requests.events.fixture.ts'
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

test.each(changes)('a change to $name invalidates the decision before reservation', ({ change }) =>
  run(
    Effect.gen(function* () {
      const team = yield* approvedStart()
      const { sql, source, store, confirm } = team

      yield* change(team)

      expect(yield* Effect.flip(confirm())).toMatchObject({ reason: 'Changed' })
      expect(tagged(yield* store.read(source), 'ThreadRequested')).toEqual([])
      expect(yield* sql`SELECT count(*) FROM board_invitations`.values).toEqual([[0]])
    }),
  ),
)

test.each(changes)('a change to $name invalidates a saved start before recovery', ({ change }) =>
  run(
    Effect.gen(function* () {
      const team = yield* reserveStart()
      const { sql, request } = team

      yield* change(team)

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
  ),
)

test('reopening a protected Board upgrades the old insert trigger and admits the approved peer once', () =>
  run(
    Effect.gen(function* () {
      const team = yield* reserveStart()
      const { sql, source, target, peer, request, room } = team

      yield* sql`DROP TRIGGER board_membership_insert`

      yield* sql`
        CREATE TRIGGER IF NOT EXISTS board_membership_insert BEFORE INSERT ON threads
        WHEN (NEW.coordinator IS NULL AND NEW.archived_at IS NULL AND EXISTS (
          SELECT room FROM team_boards
          WHERE project = COALESCE(NEW.project, NEW.cwd)
            AND group_id = CASE WHEN json_valid(NEW.thread_group) THEN json_extract(NEW.thread_group, '$.id') END
        )) OR EXISTS (
          SELECT 1 FROM threads t WHERE (t.id = NEW.id OR t.origin_input = NEW.origin_input)
            AND t.coordinator IS NULL AND EXISTS (
              SELECT room FROM team_boards
              WHERE project = COALESCE(t.project, t.cwd)
                AND group_id = CASE WHEN json_valid(t.thread_group) THEN json_extract(t.thread_group, '$.id') END
            )
        )
        BEGIN
          SELECT RAISE(ABORT, 'Board membership requires admission');
        END
      `

      const recovered = yield* recoveredStart(team)

      expect(tagged(recovered.origin, 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'completed' },
      ])

      expect(tagged(recovered.peer, 'InputAccepted').map(({ inputId }) => inputId)).toEqual([
        request,
      ])

      expect(
        yield* sql`SELECT thread_id FROM room_members WHERE room=${room} ORDER BY thread_id`.values,
      ).toEqual([source, target, peer].sort().map((id) => [id]))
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

test.each(['settings', 'private work'])(
  'a change to %s after joining retires the unaccepted invitation',
  (change) =>
    run(
      Effect.gen(function* () {
        const team = yield* placed
        const { peer, sql, store, request } = team
        const runId = RunId.make('own-work')

        if (change === 'settings') {
          yield* sql`UPDATE threads SET thinking='high' WHERE id=${peer}`
        } else {
          yield* store.appendBatch(peer, [
            ...startedInput(InputId.make('private-work'), runId),
            ended(runId),
          ])
        }

        const result = yield* recoveredStart(team)

        expect(tagged(result.origin, 'ThreadRequestClosed')).toMatchObject([
          { status: 'unavailable' },
        ])

        expect(result.provider.requests).toHaveLength(0)

        expect(tagged(result.peer, 'InputQueued').some((input) => input.inputId === request)).toBe(
          false,
        )
      }),
    ),
)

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

test.each(changes)(
  'a change to $name on the insert connection cancels admission with no partial join',
  ({ change }) =>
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
              yield* Effect.orDie(
                Effect.gen(function* () {
                  yield* change({ ...team, sql: writer })
                }),
              )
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
    ),
)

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
