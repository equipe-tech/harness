import { expect, test } from 'bun:test'

import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import { git } from './git-checkout.ts'
import { PullRequestHostFailure } from './github-pull-requests.ts'
import { primaryRepository } from './primary-remote.ts'
import { pullRequestMatch } from './pull-request-match.ts'
import {
  fakeGitHub,
  pullRequest,
  running,
  scenario,
  server,
  start,
  temporaryRepository,
} from './pull-request.fixture.ts'

const widgets = { owner: 'acme', name: 'widgets' }

const found = (number: number) =>
  pullRequestMatch({ ...pullRequest(number, `feat/${number}`, 'a'.repeat(40)), author: 'ana' })

const searching = Effect.gen(function* () {
  const { database, project } = yield* server()
  const github = fakeGitHub()
  const { authority } = yield* running(database)
  const { service } = yield* start(database, github, authority)

  const search = (query: string) => service.search({ thread: null, folder: project, query })

  return { github, project, search }
})

test('asks GitHub once for concurrent and repeated searches, and again when the answer ages', () =>
  scenario(
    Effect.gen(function* () {
      const { github, search } = yield* searching
      const answered = yield* Deferred.make<void>()

      github.behavior.searching = (repository) =>
        Effect.as(Deferred.await(answered), { repository, pullRequests: [found(1)] })

      const both = yield* Effect.forkChild(
        Effect.all([search('quota'), search('quota')], { concurrency: 'unbounded' }),
      )

      yield* Deferred.succeed(answered, undefined)

      const [first, second] = yield* Fiber.join(both)

      expect(first).toEqual({
        repository: widgets,
        hold: null,
        pullRequests: [found(1)],
        linked: [],
      })

      expect(second).toEqual(first)

      yield* TestClock.adjust('29 seconds')

      yield* search('quota')

      expect(github.searches).toHaveLength(1)

      yield* TestClock.adjust('2 seconds')

      yield* search('quota')

      expect(github.searches).toHaveLength(2)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('stops asking GitHub until a rate limit ends', () =>
  scenario(
    Effect.gen(function* () {
      const { github, search } = yield* searching
      const hold = { reason: 'RateLimited' as const, until: 60_000 }

      github.behavior.searching = () => Effect.fail(new PullRequestHostFailure({ hold }))

      expect(yield* search('a')).toMatchObject({ hold, pullRequests: [] })
      expect(yield* search('b')).toMatchObject({ hold })
      expect(github.searches).toHaveLength(1)

      github.behavior.searching = (repository) =>
        Effect.succeed({ repository, pullRequests: [found(2)] })

      yield* TestClock.adjust('61 seconds')

      expect(yield* search('a')).toMatchObject({ hold: null, pullRequests: [{ number: 2 }] })
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('says that a project has no GitHub repository without asking GitHub', () =>
  scenario(
    Effect.gen(function* () {
      const { github, project, search } = yield* searching

      yield* git(project, ['remote', 'set-url', 'origin', 'https://example.com/acme/widgets.git'])

      expect(yield* search('')).toMatchObject({ repository: null, pullRequests: [] })
      expect(github.searches).toEqual([])
    }),
  ))

test('lists the pull requests of a thread with its search', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, pushedThread } = yield* server()
      const { github, head, id } = yield* pushedThread('feat/quota')
      const { authority } = yield* running(database)

      github.world.set(5, pullRequest(5, 'feat/quota', head))

      const { service } = yield* start(database, github, authority)

      yield* service.refresh(id)

      expect(yield* service.search({ thread: id, folder: project, query: '' })).toMatchObject({
        linked: [{ number: 5, branch: 'feat/quota' }],
      })
    }),
  ))

test('reads the repository that gh resolved, then upstream, then origin', () =>
  scenario(
    Effect.gen(function* () {
      const { cwd } = yield* temporaryRepository
      const upstream = { owner: 'source', name: 'widgets' }

      expect(yield* primaryRepository(cwd)).toEqual(widgets)

      yield* git(cwd, ['remote', 'add', 'upstream', 'git@github.com:source/widgets.git'])

      expect(yield* primaryRepository(cwd)).toEqual(upstream)

      yield* git(cwd, ['config', 'remote.origin.gh-resolved', 'base'])

      expect(yield* primaryRepository(cwd)).toEqual(widgets)

      yield* git(cwd, ['config', 'remote.origin.gh-resolved', 'Source/widgets'])

      expect(yield* primaryRepository(cwd)).toEqual(upstream)

      yield* git(cwd, ['config', 'remote.origin.gh-resolved', 'base'])

      yield* git(cwd, ['config', 'remote.upstream.gh-resolved', 'base'])

      expect(yield* primaryRepository(cwd)).toEqual(upstream)
    }),
  ))
