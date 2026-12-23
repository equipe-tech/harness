import { serverDatabase } from '@harness/agent-loop/thread-database'
import type { GitHubRemote } from '@harness/contracts/github-links'
import type { ThreadId } from '@harness/contracts/ids'
import type { PullRequestHold, PullRequestTarget } from '@harness/contracts/pull-request'
import { Effect } from 'effect'

import { executionActivity } from './execution-count.ts'
import { makeFollowedCheckouts } from './followed-checkouts.ts'
import { makePullRequestAudience } from './pull-request-audience.ts'
import { makePullRequestReads } from './pull-request-reads.ts'
import { makePullRequestRepositories } from './pull-request-repositories.ts'
import { makePullRequestStore } from './pull-request-store.ts'
import { unavailable } from './workspace-unavailable.ts'

export const makePullRequestSync = Effect.fnUntraced(function* (database: string) {
  const store = yield* makePullRequestStore(database)
  const server = yield* serverDatabase(database)
  const audience = yield* makePullRequestAudience
  const repositories = makePullRequestRepositories()

  const checkouts = yield* makeFollowedCheckouts({
    store,
    repositories,
    audience,
    activity: server && executionActivity(server),
    moved: (checkout) => {
      reads.want(checkout)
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

  const refresh = Effect.fnUntraced(function* (id: ThreadId) {
    const { project } = yield* checkouts.row(id)

    checkouts.forget(project)

    yield* checkouts.scan.pipe(Effect.mapError(unavailable))

    const found = checkouts.find(id)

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
    refresh,
    lookup: (target: PullRequestTarget) => reads.lookup(repositories.state(target), target.number),
    discover: (repository: GitHubRemote) => {
      const state = repositories.state(repository)

      return Effect.as(reads.discover(state), state)
    },
    failed: (repository: GitHubRemote, hold: PullRequestHold) =>
      reads.failed(repositories.state(repository), hold),
  }
})

export type PullRequestSync = Effect.Success<ReturnType<typeof makePullRequestSync>>
