import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import type { PeerAdmission } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Option } from 'effect'

import { post } from './board-consent.fixture.ts'
import { branchExists, createBranch, git } from './git-checkout.ts'
import { approvedStart, recoveredStart, reserveStart, saveStart } from './peer-recovery.fixture.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import type { DeliveryServices } from './request-delivery.ts'
import { createThread, run, tagged } from './scenario.test-utils.ts'
import { conversation, requestServer } from './thread-requests.fixture.ts'
import { commit } from './worktree-placement.fixture.ts'

const branch = 'investigate'

const allocate = Effect.fnUntraced(function* (team: Effect.Success<ReturnType<typeof saveStart>>) {
  const { project, directory, database, peer, create, source, admission } = team
  const fs = yield* FileSystem.FileSystem

  yield* git(project, ['init', '--initial-branch=main'])

  yield* git(project, [...commit, '--allow-empty', '-m', 'Base'])

  if (create.checkout._tag === 'NewWorktree' && create.checkout.fromRemote) {
    yield* git(project, ['remote', 'add', 'origin', project])
  }

  const reserved = yield* ThreadCatalog.use(({ starts }) =>
    starts.reserveAgent(peer, create, source, admission),
  ).pipe(Effect.provide(threadCatalogLayer(database)))

  if (reserved._tag !== 'Start') {
    return yield* Effect.die('Missing peer reservation')
  }

  const token = 'harness-placement-' + reserved.allocation
  const root = join(directory, 'checkouts')

  yield* fs.makeDirectory(root)

  const path = join(yield* fs.realPath(root), reserved.allocation)

  yield* createBranch(
    project,
    'refs/heads/' + branch,
    yield* git(project, ['rev-parse', 'main']),
    token,
  )

  return { team, fs, project, path, token, allocation: reserved.allocation }
})

const lock = ({ project, path, token }: Effect.Success<ReturnType<typeof allocate>>) =>
  git(project, ['worktree', 'add', '--lock', '--reason', token, path, branch])

const allocated = Effect.flatMap(reserveStart(true), allocate)
const locked = allocated.pipe(Effect.tap(lock))

const interrupted = locked.pipe(Effect.tap(({ team }) => post(team, 'Changed before recovery')))

const pending = Effect.gen(function* () {
  const approved = yield* approvedStart(true, true)
  const { database, directory, store, policy, source, project, sql } = approved

  const { creation, execution } = yield* requestServer(
    database,
    directory,
    conversation(new Map()),
    () => join(directory, 'checkouts'),
  )

  const allocation = yield* allocate(yield* saveStart(approved)).pipe(Effect.tap(lock))
  const entry = trackRequest(source, project, allocation.team.intent, true)

  const delivery = (place: DeliveryServices['place'] = creation.placeAgent) =>
    makeRequestDelivery(store, policy, {
      ...execution,
      invitationReader: sql,
      place,
      fetchBase: creation.fetchAgentBase,
      releaseAgent: creation.releaseAgent,
    })

  yield* delivery().prefetch(entry)

  expect(entry.base).toMatchObject({ value: Option.none() })

  return { ...allocation, entry, creation, delivery }
})

test.each(['Check', 'Insert'])(
  'recovery refuses a remote repointed at %s before joining the Room',
  (at) =>
    run(
      Effect.gen(function* () {
        const { team, entry, creation, delivery, project, fs, path } = yield* pending
        const { sql, source, store, peer, request, directory, admission } = team

        const recheck: PeerAdmission = (writer, stage) =>
          Effect.gen(function* () {
            const destination = stage === at ? directory : project

            yield* git(project, ['remote', 'set-url', 'origin', destination]).pipe(Effect.orDie)

            return yield* admission(writer, stage)
          })

        const { reconcile } = delivery((target, create, title, sender, base) =>
          creation.placeAgent(target, create, title, sender, base, recheck),
        )

        yield* entry.gate.withPermit(reconcile(entry))

        expect(yield* sql`SELECT state FROM board_peer_starts`.values).toEqual([['Reserved']])
        expect(yield* sql`SELECT thread_id FROM room_members WHERE thread_id=${peer}`).toEqual([])

        expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toMatchObject([
          { request, status: 'unavailable', reason: 'Unauthorized' },
        ])

        expect(yield* fs.exists(path)).toBe(false)
      }),
    ),
)

test('cancellation before reconciliation releases the interrupted branch and checkout', () =>
  run(
    Effect.gen(function* () {
      const { team, entry, delivery, project, fs, path } = yield* pending
      const { source, store, request } = team
      const { cancel, reconcile } = delivery()

      yield* post(team, 'Changed before withdrawal')

      expect(yield* entry.gate.withPermit(cancel(entry))).toBe('withdrawn')
      expect(yield* entry.gate.withPermit(reconcile(entry))).toBe(true)

      expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'cancelled' },
      ])

      expect(yield* fs.exists(path)).toBe(false)
      expect(yield* branchExists(project, branch)).toBe(false)
    }),
  ))

test('a terminal placement error releases a pending peer checkout even without a denial', () =>
  run(
    Effect.gen(function* () {
      const { team, entry, delivery, project, fs, path } = yield* pending
      const { source, store, request, directory } = team
      const { reconcile } = delivery()

      yield* fs.makeDirectory(join(directory, '.agents', 'AGENTS.md'), { recursive: true })

      yield* entry.gate.withPermit(reconcile(entry))

      expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'failed', reason: 'InvalidSettings' },
      ])

      expect(yield* fs.exists(path)).toBe(false)
      expect(yield* branchExists(project, branch)).toBe(false)
    }),
  ))

test('a denial after branch allocation but before checkout releases the branch without creating a worktree', () =>
  run(
    Effect.gen(function* () {
      const { team, fs, project, path } = yield* allocated

      yield* post(team, 'Changed before checkout')

      const { origin } = yield* recoveredStart(team)

      expect(tagged(origin, 'ThreadRequestClosed')).toMatchObject([{ status: 'unavailable' }])
      expect(yield* fs.exists(path)).toBe(false)
      expect(yield* branchExists(project, branch)).toBe(false)
    }),
  ))

test('denied recovery preserves a committed placement even if the server stopped before unlock', () =>
  run(
    Effect.gen(function* () {
      const { team, project, path, allocation } = yield* locked
      const { database, create, peer, request, source, admission, intent } = team
      const { model, thinking, speed, group } = create

      yield* ThreadCatalog.use((catalog) =>
        catalog.create({
          startId: peer,
          origin: request,
          group,
          project,
          cwd: path,
          model,
          thinking,
          speed,
          systemPrompt: 'Review the change',
          agent: { source, admission, allocation, title: intent.title },
        }),
      ).pipe(Effect.provide(threadCatalogLayer(database)))

      yield* team.allow(false)

      const { origin } = yield* recoveredStart(team)

      expect(tagged(origin, 'ThreadRequestClosed')).toMatchObject([{ status: 'unavailable' }])
      expect(yield* git(path, ['branch', '--show-current'])).toBe(branch)
      expect(yield* branchExists(project, branch)).toBe(true)
    }),
  ))

test('recovery of a denied peer releases its interrupted checkout and branch', () =>
  run(
    Effect.gen(function* () {
      const { team, fs, project, path } = yield* interrupted
      const { origin, peer } = yield* recoveredStart(team)

      expect(tagged(origin, 'ThreadRequestClosed')).toMatchObject([
        { request: team.request, status: 'unavailable', reason: 'Unauthorized' },
      ])

      expect(peer).toEqual([])
      expect(yield* fs.exists(path)).toBe(false)
      expect(yield* branchExists(project, branch)).toBe(false)
      expect(yield* git(project, ['worktree', 'list', '--porcelain'])).not.toContain('locked')
    }),
  ))

test('denied recovery leaves an ignored local file and its locked peer checkout intact', () =>
  run(
    Effect.gen(function* () {
      const { team, fs, project, path, token } = yield* interrupted
      const file = join(path, 'private')

      yield* fs.writeFileString(join(project, '.git', 'info', 'exclude'), 'private\n')

      yield* fs.writeFileString(file, 'local work')

      const { origin } = yield* recoveredStart(team)

      expect(tagged(origin, 'ThreadRequestClosed')).toMatchObject([{ status: 'unavailable' }])
      expect(yield* fs.readFileString(file)).toBe('local work')
      expect(yield* git(project, ['worktree', 'list', '--porcelain'])).toContain('locked ' + token)
    }),
  ))

type Interrupted = Effect.Success<typeof interrupted>

const changed = [
  {
    reason: 'a commit on the allocated branch',
    alter: ({ path }: Interrupted) => git(path, [...commit, '--allow-empty', '-m', 'Local work']),
  },
  {
    reason: 'a user lock',
    alter: ({ project, path }: Interrupted) =>
      git(project, ['worktree', 'unlock', path]).pipe(
        Effect.andThen(git(project, ['worktree', 'lock', '--reason', 'user', path])),
      ),
  },
  {
    reason: 'a different thread reserving the path',
    alter: ({ team, path }: Interrupted) => createThread(team.database, path),
  },
  {
    reason: 'a different saved request',
    alter: ({ team: { sql, peer } }: Interrupted) =>
      sql`UPDATE agent_thread_starts SET request_digest='other' WHERE id=${peer}`,
  },
]

test.each(changed)('denied recovery preserves a checkout with $reason', ({ alter }) =>
  run(
    Effect.gen(function* () {
      const fixture = yield* interrupted
      const { team, path, project } = fixture

      yield* alter(fixture)

      const head = yield* git(path, ['rev-parse', 'HEAD'])
      const list = yield* git(project, ['worktree', 'list', '--porcelain'])
      const { origin, peer } = yield* recoveredStart(team)

      expect(tagged(origin, 'ThreadRequestClosed')).toMatchObject([{ status: 'unavailable' }])
      expect(peer).toEqual([])
      expect(yield* git(project, ['worktree', 'list', '--porcelain'])).toBe(list)
      expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(head)
    }),
  ),
)
