import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { PullRequestHold } from '@harness/contracts/pull-request'
import { Deferred, Effect, Fiber, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import { git } from './git-checkout.ts'
import { PullRequestHostFailure } from './github-pull-requests.ts'
import { makePullRequestStore } from './pull-request-store.ts'
import {
  commit,
  environment,
  fakeGitHub,
  gate,
  numbers,
  pullRequest,
  push,
  scenario,
  server,
  start,
  worktree,
} from './pull-request.fixture.ts'
import { failure, run } from './scenario.test-utils.ts'

const hold = (reason: PullRequestHold['reason'], until: number | null) =>
  Effect.fail(new PullRequestHostFailure({ hold: { reason, until } }))

test('reads all branches of a repository at once and never looks up the default branch', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const one = yield* worktree(project, 'feat/one')
      const two = yield* worktree(project, 'feat/two')
      const local = yield* worktree(project, 'feat/local')
      const tracked = yield* worktree(project, 'feat/tracked')

      yield* git(tracked, ['branch', '--quiet', '--set-upstream-to=origin/main'])

      const head = yield* commit(one, 'one')

      yield* push(one, 'feat/one')

      yield* push(two, 'feat/two')

      yield* push(tracked, 'feat/tracked')

      const first = yield* thread(one)
      const second = yield* thread(two)
      const onDefault = yield* thread(project)
      const unpushed = yield* thread(local)
      const renamed = yield* thread(tracked)
      const github = fakeGitHub()

      github.world.set(1, pullRequest(1, 'feat/one', head))

      github.world.set(2, pullRequest(2, 'feat/two', head))

      github.world.set(3, pullRequest(3, 'main', head, { base: 'release' }))

      github.world.set(4, pullRequest(4, 'feat/local', head))

      github.world.set(5, pullRequest(5, 'feat/tracked', head))

      const { service } = yield* start(database, github)

      yield* service.refresh(first)

      expect(github.queries).toEqual([
        { branches: ['feat/one', 'feat/tracked', 'feat/two'], numbers: [] },
      ])

      const badges = yield* numbers(service)

      expect(badges).toEqual(
        new Map([
          [first, 1],
          [second, 2],
          [renamed, 5],
        ]),
      )

      expect(badges.has(onDefault) || badges.has(unpushed)).toBe(false)
    }),
  ))

test('keeps a reused branch name from bringing back an old pull request and remembers unlinking', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const cwd = yield* worktree(project, 'feat/reused')
      const old = yield* commit(cwd, 'old')
      const head = yield* commit(cwd, 'new')

      yield* push(cwd, 'feat/reused')

      const id = yield* thread(cwd)
      const github = fakeGitHub()
      const stale = pullRequest(7, 'feat/reused', old, { state: 'Merged' })
      const landed = pullRequest(8, 'feat/reused', head, { state: 'Merged' })

      github.world.set(7, stale)

      github.world.set(8, landed)

      const { service } = yield* start(database, github)
      const target = { owner: 'acme', name: 'widgets', number: 8 }

      yield* service.refresh(id)

      expect(yield* numbers(service)).toEqual(new Map([[id, 8]]))

      yield* service.unlink({ id, target })

      yield* service.refresh(id)

      expect(yield* numbers(service)).toEqual(new Map())

      yield* service.link({ id, target: { ...target, owner: 'ACME' } })

      expect((yield* environment(service, id))?.pullRequests).toMatchObject([
        { source: 'Manual', pullRequest: { number: 8 } },
      ])

      const unknown = yield* Effect.result(service.link({ id, target: { ...target, number: 99 } }))

      const foreign = yield* Effect.result(
        service.link({ id, target: { ...target, owner: 'other' } }),
      )

      expect([failure(unknown), failure(foreign)]).toMatchObject([
        { _tag: 'PullRequestError', reason: 'Refused' },
        { _tag: 'PullRequestError', reason: 'Refused' },
      ])
    }),
  ))

test('keeps an unlinked pull request hidden after a restart', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const cwd = yield* worktree(project, 'feat/dismissed')
      const head = yield* commit(cwd, 'dismissed')

      yield* push(cwd, 'feat/dismissed')

      const id = yield* thread(cwd)
      const github = fakeGitHub()
      const target = { owner: 'acme', name: 'widgets', number: 13 }

      github.world.set(13, pullRequest(13, 'feat/dismissed', head))

      yield* start(database, github).pipe(
        Effect.flatMap(({ service }) =>
          service.refresh(id).pipe(Effect.andThen(service.unlink({ id, target }))),
        ),
        Effect.scoped,
      )

      const { service } = yield* start(database, github)

      yield* service.refresh(id)

      expect(yield* numbers(service)).toEqual(new Map())

      expect((yield* environment(service, id))?.pullRequests).toEqual([])
    }),
  ))

test('links a pull request of the parent repository from a fork that was never read', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const id = yield* thread(project)
      const github = fakeGitHub()

      github.parents.set('acme/widgets', { owner: 'upstream', name: 'widgets' })

      github.world.set(5, pullRequest(5, 'patch', 'a'.repeat(40), { owner: 'upstream' }))

      const { service } = yield* start(database, github)

      yield* service.link({ id, target: { owner: 'upstream', name: 'widgets', number: 5 } })

      expect((yield* environment(service, id))?.pullRequests).toMatchObject([
        { source: 'Manual', pullRequest: { owner: 'upstream', number: 5 } },
      ])

      const unrelated = yield* Effect.result(
        service.link({ id, target: { owner: 'stranger', name: 'widgets', number: 5 } }),
      )

      expect(failure(unrelated)).toMatchObject({ _tag: 'PullRequestError', reason: 'Refused' })

      github.parents.delete('acme/widgets')

      github.world.set(6, pullRequest(6, 'other', 'b'.repeat(40), { owner: 'upstream' }))

      const detached = yield* Effect.result(
        service.link({ id, target: { owner: 'upstream', name: 'widgets', number: 6 } }),
      )

      expect(failure(detached)).toMatchObject({ _tag: 'PullRequestError', reason: 'Refused' })
    }),
  ))

test('follows the branch of a renamed repository whose remote keeps the old name', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const cwd = yield* worktree(project, 'feat/renamed')
      const head = yield* commit(cwd, 'renamed')

      yield* push(cwd, 'feat/renamed')

      const id = yield* thread(cwd)
      const github = fakeGitHub()
      const renamed = { owner: 'acme', name: 'gadgets' }

      github.renames.set('acme/widgets', renamed)

      github.world.set(
        7,
        pullRequest(7, 'feat/renamed', head, { ...renamed, headRepository: renamed }),
      )

      const { service } = yield* start(database, github)

      yield* service.refresh(id)

      yield* service.refresh(id)

      expect(yield* environment(service, id)).toMatchObject({
        repository: renamed,
        pullRequests: [{ current: true, pullRequest: { number: 7 } }],
      })
    }),
  ))

test('reads and links with the remotes of the worktree that the thread runs in', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const own = yield* worktree(project, 'feat/own')
      const sibling = yield* worktree(project, 'feat/sibling')
      const elsewhere = 'https://github.com/other/widgets.git'

      yield* git(project, ['config', 'extensions.worktreeConfig', 'true'])

      yield* git(sibling, ['config', '--worktree', 'remote.origin.pushurl', elsewhere])

      const first = yield* thread(own)
      const second = yield* thread(sibling)
      const github = fakeGitHub()
      const target = { owner: 'other', name: 'widgets', number: 5 }

      github.world.set(5, pullRequest(5, 'patch', 'a'.repeat(40), { owner: 'other' }))

      const { service } = yield* start(database, github)

      yield* service.refresh(first)

      expect((yield* environment(service, first))?.repository).toEqual({
        owner: 'acme',
        name: 'widgets',
      })

      expect((yield* environment(service, second))?.repository).toEqual({
        owner: 'other',
        name: 'widgets',
      })

      const foreign = yield* Effect.result(service.link({ id: first, target }))

      expect(failure(foreign)).toMatchObject({ _tag: 'PullRequestError', reason: 'Refused' })

      yield* service.link({ id: second, target })

      expect(yield* numbers(service)).toEqual(new Map([[second, 5]]))
    }),
  ))

test('keeps the newer state when a slower read of the fork finishes last', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const cwd = yield* worktree(project, 'feat/upstream')
      const head = yield* commit(cwd, 'upstream')

      yield* push(cwd, 'feat/upstream')

      const forked = yield* thread(cwd)
      const numbered = yield* thread(project)
      const github = fakeGitHub()
      const target = { owner: 'upstream', name: 'widgets', number: 9 }
      const open = pullRequest(9, 'feat/upstream', head, { owner: 'upstream' })

      github.parents.set('acme/widgets', { owner: 'upstream', name: 'widgets' })

      github.world.set(9, open)

      const before = yield* makePullRequestStore(database)

      yield* before.observe(open)

      yield* before.save({
        thread: numbered,
        ...target,
        source: 'Manual',
        branch: null,
        dismissed: 0,
        linkedAt: 1,
      })

      const { service } = yield* start(database, github)
      const slow = yield* gate

      github.behavior.observing = slow.wait

      const reading = yield* service.refresh(forked).pipe(Effect.forkScoped)

      yield* Deferred.await(slow.entered)

      github.behavior.observing = Effect.void

      github.world.set(9, { ...open, state: 'Merged' })

      yield* service.refresh(numbered)

      yield* Deferred.succeed(slow.released, undefined)

      yield* Fiber.join(reading)

      expect((yield* environment(service, numbered))?.pullRequests).toMatchObject([
        { pullRequest: { state: 'Merged' } },
      ])

      const saved = yield* makePullRequestStore(database)

      expect(saved.observation(target)?.state).toBe('Merged')
    }),
  ))

test('refuses to confirm a link when the thread was deleted while GitHub answered', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const id = yield* thread(project)
      const github = fakeGitHub()
      const slow = yield* gate

      github.world.set(5, pullRequest(5, 'patch', 'a'.repeat(40)))

      github.behavior.observing = slow.wait

      const { service } = yield* start(database, github)

      const linking = yield* service
        .link({ id, target: { owner: 'acme', name: 'widgets', number: 5 } })
        .pipe(Effect.result, Effect.forkScoped)

      yield* Deferred.await(slow.entered)

      yield* Effect.sync(() => {
        using db = new Database(database)

        db.run('DELETE FROM threads WHERE id = ?', [id])
      })

      yield* Deferred.succeed(slow.released, undefined)

      expect(failure(yield* Fiber.join(linking))).toMatchObject({
        _tag: 'WorkspaceError',
        reason: 'NotFound',
      })
    }),
  ))

test('discards a read that started before the pull request was unlinked', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const cwd = yield* worktree(project, 'feat/slow')

      yield* push(cwd, 'feat/slow')

      const head = yield* commit(cwd, 'slow')
      const id = yield* thread(cwd)
      const sharing = yield* thread(cwd)
      const github = fakeGitHub()
      const target = { owner: 'acme', name: 'widgets', number: 9 }

      github.world.set(9, pullRequest(9, 'feat/slow', head, { title: 'First title' }))

      const { service } = yield* start(database, github)

      yield* service.refresh(id)

      yield* service.link({ id, target })

      yield* service.link({ id: sharing, target })

      const slow = yield* gate

      github.behavior.observing = slow.wait

      github.world.set(9, pullRequest(9, 'feat/slow', head, { title: 'Stale title' }))

      const reading = yield* service.refresh(id).pipe(Effect.forkScoped)

      yield* Deferred.await(slow.entered)

      yield* service.unlink({ id, target })

      yield* Deferred.succeed(slow.released, undefined)

      yield* Fiber.join(reading)

      expect(yield* numbers(service)).toEqual(new Map([[sharing, 9]]))

      expect((yield* environment(service, sharing))?.pullRequests).toMatchObject([
        { pullRequest: { title: 'First title' } },
      ])
    }),
  ))

test.each([
  ['a database that already has threads', 2],
  ['a new database', 0],
])('keeps incremental workspace reads working after the first setup on %s', (_, saved) =>
  run(
    Effect.gen(function* () {
      const { database, project, thread, catalog } = yield* server()

      yield* Effect.forEach(Array.from({ length: saved }), () => thread(project))

      const workers = yield* Layer.build(threadDatabaseWorkers(database))
      const inServer = Effect.provideContext(workers)

      const storage = yield* serverDatabase(database).pipe(
        inServer,
        Effect.filterOrFail((found) => found !== undefined),
      )

      yield* Layer.build(ThreadStore.sqlite(database)).pipe(inServer)

      yield* start(database, fakeGitHub()).pipe(inServer)

      const setUp = yield* storage.workspaceChanges()
      const id = yield* thread(project)

      yield* catalog.archives.archive(id, 1)

      expect((yield* storage.workspaceChanges(setUp?.cursor))?.changes).toContainEqual({
        kind: 'Thread',
        id,
      })
    }),
  ),
)

test('keeps the workspace journal and the saved badges across a restart', () =>
  run(
    Effect.gen(function* () {
      const { database, project, thread, catalog } = yield* server()
      const cwd = yield* worktree(project, 'feat/kept')
      const head = yield* commit(cwd, 'kept')

      yield* push(cwd, 'feat/kept')

      const id = yield* thread(cwd)
      const github = fakeGitHub()

      github.world.set(11, pullRequest(11, 'feat/kept', head))

      const journal = Effect.sync(() => {
        using db = new Database(database, { readonly: true })

        return db
          .query(
            'SELECT epoch, schema_cookie = (SELECT schema_version FROM pragma_schema_version) AS current FROM workspace_change_cursor',
          )
          .get()
      })

      const workers = yield* Layer.build(threadDatabaseWorkers(database))

      const openStore = Effect.provideContext(
        Layer.build(ThreadStore.sqlite(database)).pipe(Effect.scoped),
        workers,
      )

      const restart = Effect.provideContext(start(database, github), workers)

      yield* openStore

      yield* restart.pipe(
        Effect.flatMap(({ service }) => service.refresh(id)),
        Effect.scoped,
      )

      yield* openStore

      const before = yield* journal

      yield* catalog.archives.archive(id, 1)

      const reads = github.queries.length
      const { service } = yield* restart

      expect(yield* journal).toEqual(before)

      expect(before).toMatchObject({ current: 1 })

      expect(yield* numbers(service)).toEqual(new Map([[id, 11]]))

      yield* service.refresh(id)

      expect(github.queries).toHaveLength(reads)

      const archived = yield* Effect.result(
        service.unlink({ id, target: { owner: 'acme', name: 'widgets', number: 11 } }),
      )

      expect(failure(archived)).toMatchObject({ reason: 'Archived' })
    }),
  ))

test('keeps the last state while GitHub limits reads and retries after other failures', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const cwd = yield* worktree(project, 'feat/held')
      const head = yield* commit(cwd, 'held')

      yield* push(cwd, 'feat/held')

      const id = yield* thread(cwd)
      const onDefault = yield* thread(project)
      const github = fakeGitHub()

      github.world.set(12, pullRequest(12, 'feat/held', head))

      const { service } = yield* start(database, github)
      const refused = { _tag: 'WorkspaceError', reason: 'Unavailable' } as const

      yield* service.refresh(id)

      github.behavior.observing = hold('Offline', null)

      const offline = yield* Effect.result(service.refresh(id))
      const retried = yield* Effect.result(service.refresh(id))

      expect([failure(offline), failure(retried)]).toMatchObject([refused, refused])

      expect(github.queries).toHaveLength(3)

      github.behavior.observing = hold('RateLimited', 60_000)

      const limited = yield* Effect.result(service.refresh(id))
      const stillLimited = yield* Effect.result(service.refresh(id))

      expect([failure(limited), failure(stillLimited)]).toMatchObject([refused, refused])

      yield* service.refresh(onDefault)

      expect(github.queries).toHaveLength(4)

      expect(yield* environment(service, id)).toMatchObject({
        hold: { reason: 'RateLimited', until: 60_000 },
        pullRequests: [{ pullRequest: { number: 12 } }],
      })

      github.behavior.observing = Effect.void

      yield* TestClock.adjust('61 seconds')

      yield* service.refresh(id)

      expect(yield* environment(service, id)).toMatchObject({ hold: null })

      github.behavior.merging = hold('SignedOut', null)

      const merged = yield* Effect.result(
        service.merge({
          id,
          target: { owner: 'acme', name: 'widgets', number: 12 },
          base: 'main',
          head,
          queued: false,
        }),
      )

      expect(failure(merged)).toMatchObject({ _tag: 'WorkspaceError', reason: 'Unavailable' })

      expect(yield* environment(service, id)).toMatchObject({
        hold: { reason: 'SignedOut' },
        merge: null,
      })

      github.behavior.merging = Effect.succeed({ outcome: 'Merged' })

      github.behavior.observing = hold('Offline', null)

      expect(
        yield* service.merge({
          id,
          target: { owner: 'acme', name: 'widgets', number: 12 },
          base: 'main',
          head,
          queued: false,
        }),
      ).toBe('Merged')
    }),
  ))
