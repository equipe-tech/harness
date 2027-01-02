import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Option } from 'effect'

import { git } from './git-checkout.ts'
import { peerAdmission } from './peer-admission.ts'
import { approvedStart } from './peer-recovery.fixture.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import { released } from './room-delivery.fixture.ts'
import { reply, run, tagged } from './scenario.test-utils.ts'
import { missingCapacity } from './sender-requests.ts'
import { conversation, requestServer } from './thread-requests.fixture.ts'

const batch = approvedStart(false, false, 'reviewer')

test('a conflict on the second placement rolls back the entire approved batch', () =>
  run(
    Effect.gen(function* () {
      const { database, project, source, store, confirm, placements, sql } = yield* batch
      const second = yield* Effect.fromNullishOr(placements[1])

      yield* ThreadCatalog.use((catalog) =>
        catalog.create({
          startId: second.target,
          cwd: project,
          systemPrompt: 'Independent thread',
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
        }),
      ).pipe(Effect.provide(threadCatalogLayer(database)))

      expect(yield* Effect.flip(confirm())).toMatchObject({ reason: 'Conflict' })
      expect(yield* sql`SELECT revision FROM team_boards`.values).toEqual([[0]])
      expect(yield* sql`SELECT slots FROM team_boards`.values).toEqual([[8]])
      expect(yield* sql`SELECT revision FROM board_objectives`.values).toEqual([[1]])

      expect(yield* sql`SELECT id FROM board_operations`).toEqual([])
      expect(yield* sql`SELECT count(*) FROM board_invitations`.values).toEqual([[0]])
      expect(yield* sql`SELECT count(*) FROM board_dispatches`.values).toEqual([[0]])
      expect(yield* sql`SELECT count(*) FROM board_peer_starts`.values).toEqual([[0]])
      expect(tagged(yield* store.read(source), 'ThreadRequested')).toEqual([])
    }),
  ))

const startBatch = Effect.fnUntraced(function* (team: Effect.Success<typeof batch>) {
  const { database, directory, project, source, policy, store, sql } = team

  const server = yield* requestServer(
    database,
    directory,
    conversation(new Map(team.placements.map(({ target }) => [target, [reply('Done.')]]))),
    () => join(directory, 'checkouts'),
  )

  const { execution, creation } = server
  const saved = yield* team.confirm()

  if (saved._tag !== 'Saved') {
    return yield* Effect.die('Missing saved batch')
  }

  const { intent } = yield* Effect.fromNullishOr(saved.dispatches[1])
  const first = trackRequest(source, project, saved.dispatches[0].intent, true)
  const sibling = trackRequest(source, project, intent, true)

  const { reconcile, prefetch } = makeRequestDelivery(store, policy, {
    ...execution,
    place: creation.placeAgent,
    fetchBase: creation.fetchAgentBase,
    releaseAgent: creation.releaseAgent,
    invitationReader: sql,
  })

  return { team, server, first, sibling, reconcile, prefetch, receipt: saved.receipt }
})

test('an unreadable remote reservation exhausts placement retries and releases its joined sibling and capacity', () =>
  run(
    Effect.gen(function* () {
      const team = yield* approvedStart(true, true, 'reviewer')
      const { project, source, peer, request, store, sql, create } = team
      const fs = yield* FileSystem.FileSystem

      yield* git(project, ['remote', 'add', 'origin', project])

      const { server, first: remote, sibling, reconcile, prefetch } = yield* startBatch(team)
      const { catalog } = server
      const reviewer = sibling.intent.target

      yield* catalog.starts.reserveAgent(peer, create, source, peerAdmission(remote))

      yield* reconcile(sibling)

      expect(
        yield* sql`SELECT state FROM board_peer_starts WHERE input_id=${sibling.intent.request}`
          .values,
      ).toEqual([['Joined']])

      expect(tagged(yield* store.read(reviewer), 'InputQueued')).toEqual([])

      const missing = join(project, '.git', 'refs', 'heads', 'unreadable')

      yield* fs.writeFileString(missing, 'f'.repeat(40) + '\n')

      const attempt = prefetch(remote).pipe(Effect.andThen(reconcile(remote)))

      expect(yield* Effect.flip(attempt)).toMatchObject({ reason: 'Unavailable' })
      expect(yield* Effect.flip(attempt)).toMatchObject({ reason: 'Unavailable' })
      expect(yield* missingCapacity(sql, source)).toBe(2)

      yield* attempt

      expect(remote.closed).toBe(true)
      expect(yield* attempt).toBe(true)
      expect(yield* missingCapacity(sql, source)).toBe(1)
      expect(yield* catalog.find(peer)).toEqual(Option.none())

      yield* fs.remove(missing)

      yield* reconcile(sibling)

      yield* released(server, reviewer)

      yield* reconcile(sibling)

      expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'failed', reason: 'Unavailable' },
        { request: sibling.intent.request, status: 'completed' },
      ])

      expect(yield* missingCapacity(sql, source)).toBe(0)
    }),
  ))

const waiting = Effect.gen(function* () {
  const saved = yield* startBatch(yield* batch)
  const { first, reconcile, team } = saved

  yield* git(team.project, ['branch', '-D', 'review-base'])

  yield* reconcile(first)

  return saved
})

test('a joined peer waits for a sibling placement to fail before accepting its first input', () =>
  run(
    Effect.gen(function* () {
      const { team, server, first, sibling, reconcile } = yield* waiting
      const { request, peer, sql, store, source } = team

      expect(
        yield* sql`SELECT state FROM board_peer_starts WHERE input_id=${request}`.values,
      ).toEqual([['Joined']])

      expect(tagged(yield* store.read(peer), 'InputQueued')).toEqual([])

      yield* reconcile(sibling)

      const failed = { request: sibling.intent.request, status: 'failed', reason: 'BranchMissing' }

      expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toMatchObject([failed])
      expect(yield* server.catalog.find(sibling.intent.target)).toEqual(Option.none())

      yield* reconcile(first)

      yield* released(server, peer)

      yield* reconcile(first)

      expect(
        tagged(yield* store.read(peer), 'InputAccepted').map(({ inputId }) => inputId),
      ).toEqual([request])

      expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toMatchObject([
        failed,
        { request, status: 'completed' },
      ])
    }),
  ))

test('a retired peer keeps its saved batch receipt without reopening either closed delivery', () =>
  run(
    Effect.gen(function* () {
      const { team, sibling, reconcile, receipt } = yield* waiting
      const { source, peer, request, store, sql, plan, command, asSource } = team

      yield* sql`UPDATE threads SET thinking='high' WHERE id=${peer}`

      const board = yield* team.reopen()
      const replay = asSource(board.startPeers(plan('reserve'), command, false))
      const second = yield* Effect.fromNullishOr(team.placements[1])
      const first = { target: peer, request }
      const other = { target: second.target, request: second.create.inputId }

      expect(yield* replay).toMatchObject({
        _tag: 'Saved',
        receipt,
        dispatches: [
          { intent: first, closed: true },
          { intent: other, closed: false },
        ],
      })

      yield* reconcile(sibling)

      expect(yield* replay).toMatchObject({
        _tag: 'Saved',
        receipt,
        dispatches: [
          { intent: first, closed: true },
          { intent: other, closed: true },
        ],
      })

      expect(tagged(yield* store.read(source), 'ThreadRequested')).toMatchObject([first, other])
      expect(yield* sql`SELECT count(*) FROM board_dispatches`.values).toEqual([[2]])
      expect(yield* sql`SELECT count(*) FROM board_operations`.values).toEqual([[1]])
      expect(yield* sql`SELECT slots FROM team_boards`.values).toEqual([[6]])
      expect(yield* sql`SELECT revision FROM board_objectives`.values).toEqual([[2]])

      yield* team.allow(false)

      expect(yield* Effect.flip(replay)).toMatchObject({ reason: 'Denied' })
    }),
  ))
