import type { GitHubRemote } from '@harness/contracts/github-links'
import type { ThreadId } from '@harness/contracts/ids'
import type { PullRequestHold, PullRequestTarget } from '@harness/contracts/pull-request'
import { Effect, FiberMap } from 'effect'

import type { ExecutionActivity } from './execution-count.ts'
import { makeFollowedCheckouts } from './followed-checkouts.ts'
import { makePullRequestAudience } from './pull-request-audience.ts'
import { makePullRequestReads } from './pull-request-reads.ts'
import { makePullRequestRepositories } from './pull-request-repositories.ts'
import { makePullRequestStore } from './pull-request-store.ts'
import type { RemoteCommand } from './remote-commands.ts'
import { unavailable } from './workspace-unavailable.ts'

const rereadDelays = ['1 second', '14 seconds'] as const

export const makePullRequestSync = Effect.fnUntraced(function* (
  database: string,
  activity: ExecutionActivity,
) {
  const store = yield* makePullRequestStore(database)
  const audience = yield* makePullRequestAudience
  const repositories = makePullRequestRepositories()

  const checkouts = yield* makeFollowedCheckouts({
    store,
    repositories,
    audience,
    activity,
    moved: (checkout, reach) => {
      reads.want(checkout, reach)
    },
  })

  const reads = yield* makePullRequestReads({
    store,
    repositories,
    audience,
    checkouts: checkouts.list,
    claims: checkouts.claims,
  })

  const pass = checkouts.scanWhenStale.pipe(
    Effect.andThen(reads.dispatch),
    Effect.catchCause((cause) => Effect.logWarning('Could not follow pull requests.', cause)),
  )

  const run = Effect.gen(function* () {
    yield* audience.rest('3 seconds')

    while (true) {
      audience.rouse()

      yield* pass

      yield* audience.rest('5 seconds')
    }
  })

  const startReread = yield* FiberMap.makeRuntime<never, string>()
  const rereading = new Map<string, Map<string, RemoteCommand>>()

  const commandEnded = (command: RemoteCommand) => {
    const project = checkouts.projectOf(command)
    const ended = rereading.get(project) ?? new Map<string, RemoteCommand>()

    rereading.set(project, ended.set(JSON.stringify(command), command))

    startReread(
      project,
      Effect.forEach(
        rereadDelays,
        (delay) =>
          Effect.andThen(
            Effect.sleep(delay),
            Effect.sync(() => checkouts.commandsEnded(ended.values())),
          ),
        { discard: true },
      ).pipe(Effect.andThen(Effect.sync(() => rereading.delete(project)))),
    )
  }

  const rescan = Effect.fnUntraced(function* (id: ThreadId) {
    const { project } = yield* checkouts.row(id)

    checkouts.forget(project)

    yield* checkouts.scan.pipe(Effect.mapError(unavailable))

    return checkouts.find(id)
  })

  const refresh = Effect.fnUntraced(function* (id: ThreadId) {
    const found = yield* rescan(id)

    if (found === undefined) {
      return
    }

    const complete = yield* reads.refresh(found)

    audience.publish()

    if (!complete) {
      return yield* unavailable()
    }
  })

  return {
    store,
    audience,
    repositories,
    checkouts,
    reads,
    run,
    rescan,
    refresh,
    commandEnded,
    record: reads.record,
    canonical: ({ number, ...repository }: PullRequestTarget): PullRequestTarget => {
      const { owner, name } = repositories.find(repository)?.canonical ?? repository

      return { owner, name, number }
    },
    lookup: (target: PullRequestTarget) =>
      reads.lookup(repositories.state(target), { branches: [], numbers: [target.number] }),
    lookupBranch: (repository: GitHubRemote, branch: string) =>
      reads.lookup(repositories.state(repository), { branches: [branch], numbers: [] }),
    discover: (repository: GitHubRemote) => {
      const state = repositories.state(repository)

      return Effect.as(reads.discover(state), state)
    },
    failed: (repository: GitHubRemote, hold: PullRequestHold) =>
      reads.failed(repositories.state(repository), hold),
  }
})

export type PullRequestSync = Effect.Success<ReturnType<typeof makePullRequestSync>>
