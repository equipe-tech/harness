import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { GitHubRemote } from '@harness/contracts/github-links'
import type { ThreadId } from '@harness/contracts/ids'
import { PullRequestError } from '@harness/contracts/pull-request'
import type {
  PullRequest,
  PullRequestCheck,
  PullRequestHold,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import type { PullRequestDetail } from '@harness/contracts/pull-request-detail'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Clock, Context, Deferred, Effect, FileSystem, Layer, Queue, Stream } from 'effect'
import type { Scope } from 'effect'

import { git } from './git-checkout.ts'
import { GitHubPullRequests } from './github-pull-requests.ts'
import type { MergeStart, PullRequestHostFailure } from './github-pull-requests.ts'
import type { ObserveQuery } from './pull-request-lookup.ts'
import { pullRequestsLayer } from './pull-request-service.ts'
import { PullRequests } from './pull-requests.ts'
import { runTimed } from './scenario.test-utils.ts'
import { ThreadExecution } from './thread-execution.ts'

export const scenario = <A, E>(
  program: Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>,
) => Effect.runPromise(runTimed(program.pipe(Effect.provide(BunServices.layer))))

export const commit = (cwd: string, message: string) =>
  git(cwd, ['commit', '--quiet', '--allow-empty', '-m', message]).pipe(
    Effect.andThen(git(cwd, ['rev-parse', 'HEAD'])),
  )

export const push = (cwd: string, branch: string) =>
  git(cwd, ['update-ref', `refs/remotes/origin/${branch}`, 'HEAD'])

export const repository = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem

  yield* fs.makeDirectory(directory, { recursive: true })

  yield* git(directory, ['init', '--quiet', '--initial-branch=main'])

  yield* git(directory, ['config', 'user.email', 'fixture@example.com'])

  yield* git(directory, ['config', 'user.name', 'Fixture'])

  yield* git(directory, ['config', 'commit.gpgsign', 'false'])

  yield* git(directory, ['config', 'push.default', 'simple'])

  yield* git(directory, ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'])

  yield* commit(directory, 'start')

  yield* push(directory, 'main')

  yield* git(directory, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])

  return directory
})

export const temporaryRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const cwd = yield* repository(join(yield* fs.makeTempDirectoryScoped(), 'project'))

  return { fs, cwd }
})

export const worktree = (project: string, branch: string) => {
  const cwd = join(project, '..', branch.replaceAll('/', '-'))

  return git(project, ['worktree', 'add', '--quiet', '-b', branch, cwd, 'main']).pipe(
    Effect.as(cwd),
  )
}

export const pullRequest = (
  number: number,
  branch: string,
  head: string,
  changes: Partial<PullRequest> = {},
): PullRequest => ({
  owner: 'acme',
  name: 'widgets',
  number,
  title: `Change ${number}`,
  url: `https://github.com/acme/widgets/pull/${number}`,
  state: 'Open',
  branch,
  headRepository: { owner: 'acme', name: 'widgets' },
  head,
  checks: 'Passing',
  review: 'None',
  unresolved: 0,
  merge: 'Clean',
  base: 'main',
  checkRuns: [],
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  updatedAt: number,
  observedAt: 1,
  stack: null,
  queue: null,
  usesQueue: false,
  canMerge: true,
  methods: ['Squash'],
  ...changes,
})

export const checkRun = (name: string, state: PullRequestCheck['state']): PullRequestCheck => ({
  name,
  state,
  url: null,
})

const pullRequestDetail = (found: PullRequest): PullRequestDetail => ({
  pullRequest: found,
  author: null,
  createdAt: 0,
  body: '',
  ended: null,
  behindBy: 0,
  reviewers: [],
  suggested: [],
  comments: 0,
  openConversations: 0,
  activity: [],
  omitted: false,
  autoMerge: null,
  canAutoMerge: false,
  canReopen: false,
  canDeleteBranch: false,
})

type Behavior = {
  detailing: Effect.Effect<void, PullRequestHostFailure>
  observing: Effect.Effect<void, PullRequestHostFailure>
  merging: Effect.Effect<MergeStart, PullRequestHostFailure>
  stamping: boolean
  reserve: PullRequestHold | null
  confirming: Effect.Effect<void>
  searching: GitHubPullRequests['Service']['search']
}

export const fakeGitHub = () => {
  const world = new Map<number, PullRequest>()
  const queries: Array<ObserveQuery> = []
  const parents = new Map<string, GitHubRemote>()
  const renames = new Map<string, GitHubRemote>()
  const repositories = new Set<string>()
  const merges: Array<unknown> = []
  const searches: Array<{ readonly repository: GitHubRemote; readonly query: string }> = []

  const behavior: Behavior = {
    detailing: Effect.void,
    observing: Effect.void,
    merging: Effect.succeed({ outcome: 'Merged' }),
    stamping: false,
    reserve: null,
    confirming: Effect.void,
    searching: (repository) => Effect.succeed({ repository, pullRequests: [] }),
  }

  const layer = Layer.succeed(GitHubPullRequests, {
    confirmAccount: Effect.suspend(() => behavior.confirming),
    reserve: (now) => ((behavior.reserve?.until ?? 0) > now ? behavior.reserve : null),
    observe: ({ owner, name }, query) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        repositories.add(`${owner}/${name}`)

        queries.push({
          branches: query.branches.toSorted(),
          numbers: query.numbers.toSorted((left, right) => left - right),
        })

        const found = [...world.values()].map((entry) =>
          behavior.stamping ? { ...entry, observedAt: now } : entry,
        )

        const answer = {
          repository: renames.get(`${owner}/${name}`) ?? { owner, name },
          defaultBranch: 'main',
          parent: parents.get(`${owner}/${name}`) ?? null,
          branches: new Map(
            query.branches.map((branch) => [
              branch,
              found.filter((entry) => entry.branch === branch),
            ]),
          ),
          pullRequests: new Map(
            found.flatMap((entry) =>
              query.numbers.includes(entry.number) ? [[entry.number, entry] as const] : [],
            ),
          ),
        }

        return Effect.as(behavior.observing, answer)
      }),
    detail: ({ number }) =>
      Effect.fromNullishOr(world.get(number)).pipe(
        Effect.mapError(
          () => new PullRequestError({ reason: 'Refused', detail: 'No such pull request.' }),
        ),
        Effect.tap(() => behavior.detailing),
        Effect.map(pullRequestDetail),
      ),
    files: () => Effect.die('Unexpected file read'),
    search: (repository, query) =>
      Effect.suspend(() => {
        searches.push({ repository, query })

        return behavior.searching(repository, query)
      }),
    change: () => Effect.die('Unexpected change'),
    markReady: () =>
      Effect.fail(new PullRequestError({ reason: 'Changed', detail: 'The head moved.' })),
    merge: (request) =>
      Effect.suspend(() => {
        merges.push(request)

        return behavior.merging
      }),
  })

  return { world, queries, parents, renames, repositories, merges, searches, behavior, layer }
}

export const gate = Effect.gen(function* () {
  const entered = yield* Deferred.make<void>()
  const released = yield* Deferred.make<void>()

  return {
    entered,
    released,
    wait: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(released))),
  }
})

export const server = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem

  const directory = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: 'harness-pull-requests-' }),
  )

  const database = join(directory, 'threads.sqlite')
  const project = yield* repository(join(directory, 'project'))

  yield* Layer.build(ThreadStore.sqlite(database))

  const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)

  const thread = (cwd: string, root = project) =>
    catalog.create({
      cwd,
      ...(cwd !== root && { project: root }),
      systemPrompt: 'Fixture system prompt.',
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
    })

  const pushedThread = Effect.fnUntraced(function* (branch: string) {
    const cwd = yield* worktree(project, branch)
    const head = yield* commit(cwd, branch)

    yield* push(cwd, branch)

    return { cwd, head, id: yield* thread(cwd), github: fakeGitHub() }
  })

  return { directory, database, project, catalog, thread, pushedThread }
})

export const running = Effect.fnUntraced(function* (database: string) {
  const workers = yield* Layer.build(threadDatabaseWorkers(database))

  yield* serverDatabase(database).pipe(
    Effect.filterOrFail((found) => found !== undefined),
    Effect.provideContext(workers),
  )

  const authority = yield* makeThreadAuthority

  return { workers, authority }
})

export const start = Effect.fnUntraced(function* (
  database: string,
  github: ReturnType<typeof fakeGitHub>,
  authority: ThreadAuthority,
  execution: Layer.Layer<ThreadExecution> = ThreadExecution.readOnly,
) {
  const context = yield* Layer.build(
    pullRequestsLayer(database, authority).pipe(
      Layer.provideMerge(execution),
      Layer.provide([github.layer, BunServices.layer]),
    ),
  )

  return {
    service: Context.get(context, PullRequests),
    changes: Context.get(context, ThreadExecution).changes,
    remoteCommands: Context.get(context, ThreadExecution).remoteCommands,
  }
})

export const follow = <A, E>(stream: Stream.Stream<A, E>) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<A>()

    yield* stream.pipe(
      Stream.runForEach((value) => Queue.offer(queue, value)),
      Effect.forkScoped,
    )

    const until = (accepts: (value: A) => boolean) =>
      Queue.take(queue).pipe(Effect.repeat({ until: accepts }))

    return { next: Queue.take(queue), until }
  })

const current = <A, E>(stream: Stream.Stream<A, E>) =>
  stream.pipe(
    Stream.runHead,
    Effect.map((head) => (head._tag === 'Some' ? head.value : undefined)),
  )

export const environment = (service: PullRequests['Service'], id: ThreadId) =>
  current<ThreadEnvironment, unknown>(service.watch(id))

export const numbers = (service: PullRequests['Service']) =>
  current(service.badges).pipe(
    Effect.map((badges) => new Map(badges?.map((badge) => [badge.id, badge.number]))),
  )
