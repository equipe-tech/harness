import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Clock, Deferred, Effect, Fiber, FileSystem } from 'effect'
import { TestClock } from 'effect/testing'

import { makeFollowedCheckouts } from './followed-checkouts.ts'
import { git } from './git-checkout.ts'
import { PullRequestHostFailure } from './github-pull-requests.ts'
import { makePullRequestAudience } from './pull-request-audience.ts'
import { makePullRequestReads } from './pull-request-reads.ts'
import { makePullRequestRepositories } from './pull-request-repositories.ts'
import { makePullRequestStore } from './pull-request-store.ts'
import {
  environment,
  fakeGitHub,
  follow,
  gate,
  numbers,
  pullRequest,
  push,
  repository,
  scenario,
  server,
  start,
  worktree,
} from './pull-request.fixture.ts'
import { failure, run } from './scenario.test-utils.ts'

const write = (database: string, statement: string, ...values: ReadonlyArray<string>) =>
  Effect.sync(() => {
    using db = new Database(database)

    db.run(statement, [...values])
  })

test('serves without pull requests when its tables cannot be set up', () =>
  run(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const id = yield* thread(project)

      yield* write(database, 'CREATE TABLE thread_pull_requests (other TEXT)')

      const { service } = yield* start(database, fakeGitHub(), yield* makeThreadAuthority)

      yield* service.refresh(id)

      expect(yield* numbers(service)).toEqual(new Map())
    }),
  ))

test('skips a saved link it cannot read and keeps the others', () =>
  run(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const cwd = yield* worktree(project, 'feat/saved')

      yield* push(cwd, 'feat/saved')

      const id = yield* thread(cwd)
      const other = yield* thread(project)
      const github = fakeGitHub()

      github.world.set(3, pullRequest(3, 'feat/saved', 'a'.repeat(40)))

      github.world.set(4, pullRequest(4, 'feat/other', 'b'.repeat(40)))

      yield* start(database, github, yield* makeThreadAuthority).pipe(
        Effect.flatMap(({ service }) =>
          service
            .refresh(id)
            .pipe(
              Effect.andThen(
                service.link({ id: other, target: { owner: 'acme', name: 'widgets', number: 4 } }),
              ),
            ),
        ),
        Effect.scoped,
      )

      yield* write(
        database,
        "UPDATE thread_pull_requests SET source = 'Nonsense' WHERE thread_id = ?",
        other,
      )

      const { service } = yield* start(database, github, yield* makeThreadAuthority)

      expect(yield* numbers(service)).toEqual(new Map([[id, 3]]))
    }),
  ))

test('forgets the links and observations of a deleted thread', () =>
  run(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const id = yield* thread(project)
      const store = yield* makePullRequestStore(database)
      const found = pullRequest(5, 'feat/gone', 'a'.repeat(40))

      yield* store.observe(found)

      yield* store.save({
        thread: id,
        owner: 'acme',
        name: 'widgets',
        number: 5,
        source: 'Manual',
        branch: null,
        dismissed: 0,
        linkedAt: 1,
      })

      yield* write(database, 'DELETE FROM threads WHERE id = ?', id)

      yield* store.threads([])

      expect(store.links(id).size).toBe(0)

      expect(store.observation(found)).toBeUndefined()
    }),
  ))

test('keeps a thread that was opened while the checkouts were being read', () =>
  run(
    Effect.gen(function* () {
      const { database, project, thread, catalog } = yield* server()
      const busy = yield* worktree(project, 'feat/busy')

      yield* thread(busy)

      const archived = yield* thread(project)

      yield* catalog.archives.archive(archived, 1)

      const disk = yield* FileSystem.FileSystem
      const slow = yield* gate
      const store = yield* makePullRequestStore(database)

      const checkouts = yield* makeFollowedCheckouts({
        store,
        repositories: makePullRequestRepositories(),
        audience: yield* makePullRequestAudience,
        activity: yield* makeThreadAuthority,
        moved: () => undefined,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...disk,
          readFileString: (path, encoding) =>
            path === join(busy, '.git')
              ? Effect.andThen(slow.wait, disk.readFileString(path, encoding))
              : disk.readFileString(path, encoding),
        }),
      )

      const scanning = yield* checkouts.scan.pipe(Effect.forkScoped)

      yield* Deferred.await(slow.entered)

      yield* checkouts.checkout(archived)

      yield* Deferred.succeed(slow.released, undefined)

      yield* Fiber.join(scanning)

      expect(checkouts.find(archived)?.id).toBe(archived)
    }),
  ))

test('shows no rate limit on the panel once it has expired', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const id = yield* thread(project)
      const github = fakeGitHub()
      const { service } = yield* start(database, github, yield* makeThreadAuthority)

      github.behavior.observing = Effect.fail(
        new PullRequestHostFailure({ hold: { reason: 'RateLimited', until: 60_000 } }),
      )

      yield* Effect.result(
        service.link({ id, target: { owner: 'acme', name: 'widgets', number: 1 } }),
      )

      expect(yield* environment(service, id)).toMatchObject({ hold: { until: 60_000 } })

      yield* TestClock.adjust('61 seconds')

      expect(yield* environment(service, id)).toMatchObject({ hold: null })
    }),
  ))

test('tells watchers once when a rate limit expires', () =>
  scenario(
    Effect.gen(function* () {
      const { database } = yield* server()
      const audience = yield* makePullRequestAudience
      const repositories = makePullRequestRepositories()

      const reads = yield* makePullRequestReads({
        store: yield* makePullRequestStore(database),
        repositories,
        audience,
        checkouts: () => [],
        claims: () => true,
      }).pipe(Effect.provide(fakeGitHub().layer))

      let published = 0

      yield* audience.listen(() => {
        published += 1
      })

      yield* reads.failed(repositories.state({ owner: 'acme', name: 'widgets' }), {
        reason: 'RateLimited',
        until: 60_000,
      })

      yield* TestClock.adjust('59 seconds')

      yield* reads.dispatch

      const whileLimited = published

      yield* TestClock.adjust('1 second')

      yield* reads.dispatch

      yield* reads.dispatch

      expect([whileLimited, published]).toEqual([1, 2])
    }),
  ))

test('stops reading every repository until a rate limit resets', () =>
  scenario(
    Effect.gen(function* () {
      const { database, directory, project, thread } = yield* server()
      const gadgets = yield* repository(join(directory, 'gadgets'))

      yield* git(gadgets, ['remote', 'set-url', 'origin', 'https://github.com/acme/gadgets.git'])

      const one = yield* worktree(project, 'feat/one')
      const two = yield* worktree(gadgets, 'feat/two')

      yield* push(one, 'feat/one')

      yield* push(two, 'feat/two')

      const first = yield* thread(one)
      const second = yield* thread(two, gadgets)
      const github = fakeGitHub()
      const { service } = yield* start(database, github, yield* makeThreadAuthority)

      github.behavior.observing = Effect.fail(
        new PullRequestHostFailure({ hold: { reason: 'RateLimited', until: 60_000 } }),
      )

      const limited = yield* Effect.result(service.refresh(first))

      github.behavior.observing = Effect.void

      const elsewhere = yield* Effect.result(service.refresh(second))

      expect([failure(limited), failure(elsewhere)]).toMatchObject([
        { _tag: 'WorkspaceError', reason: 'Unavailable' },
        { _tag: 'WorkspaceError', reason: 'Unavailable' },
      ])

      expect(github.queries).toEqual([{ branches: ['feat/one'], numbers: [] }])

      expect(yield* environment(service, second)).toMatchObject({
        hold: { reason: 'RateLimited', until: 60_000 },
        checked: false,
      })

      yield* TestClock.adjust('61 seconds')

      yield* service.refresh(second)

      expect(github.repositories).toEqual(new Set(['acme/widgets', 'acme/gadgets']))

      expect(yield* environment(service, second)).toMatchObject({ hold: null, checked: true })
    }),
  ))

test('pauses automatic reads on a reserved quota but still answers a refresh', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const cwd = yield* worktree(project, 'feat/reserved')

      yield* push(cwd, 'feat/reserved')

      const id = yield* thread(cwd)
      const github = fakeGitHub()
      const until = (yield* Clock.currentTimeMillis) + 60 * 60_000
      const reserve = { reason: 'RateLimited', until, reserved: true } as const

      github.behavior.reserve = reserve

      github.world.set(3, pullRequest(3, 'feat/reserved', 'a'.repeat(40)))

      const { service } = yield* start(database, github, yield* makeThreadAuthority)

      const paused = yield* environment(service, id)

      yield* TestClock.adjust('2 minutes')

      expect(paused?.hold).toEqual(reserve)
      expect(github.queries).toEqual([])

      yield* service.refresh(id)

      expect(yield* numbers(service)).toEqual(new Map([[id, 3]]))
    }),
  ))

const reservedPanel = Effect.gen(function* () {
  const { database, project, thread } = yield* server()
  const cwd = yield* worktree(project, 'feat/reserved')

  yield* push(cwd, 'feat/reserved')

  const id = yield* thread(cwd)
  const github = fakeGitHub()
  const reserve = { reason: 'RateLimited', until: 10 * 60_000, reserved: true } as const

  github.behavior.reserve = reserve

  github.world.set(3, pullRequest(3, 'feat/reserved', 'a'.repeat(40)))

  const { service } = yield* start(database, github, yield* makeThreadAuthority)
  const panel = yield* follow(service.watch(id))

  expect((yield* panel.next).hold).toEqual(reserve)

  return { github, panel }
})

const resumed = { hold: null, checked: true, pullRequests: [{ pullRequest: { number: 3 } }] }

const pass = TestClock.adjust('5 seconds').pipe(
  Effect.andThen(TestClock.withLive(Effect.sleep('5 millis'))),
)

const passesUntilFound = (panel: Effect.Success<typeof reservedPanel>['panel']) =>
  panel
    .until(({ pullRequests }) => pullRequests.length > 0)
    .pipe(Effect.raceFirst(Effect.forever(pass)))

test('resumes a watched pull request when the reserve ends, without a refresh', () =>
  scenario(
    Effect.gen(function* () {
      const { github, panel } = yield* reservedPanel

      yield* Effect.repeat(pass, { times: 107 })

      expect(github.queries).toEqual([])

      expect(yield* passesUntilFound(panel)).toMatchObject(resumed)
    }),
  ))

test('resumes before the reserve ends when another login is active', () =>
  scenario(
    Effect.gen(function* () {
      const { github, panel } = yield* reservedPanel

      github.behavior.confirming = Effect.sync(() => {
        github.behavior.reserve = null
      })

      expect(yield* passesUntilFound(panel)).toMatchObject(resumed)

      expect(yield* Clock.currentTimeMillis).toBeLessThan(10 * 60_000)
    }),
  ))
