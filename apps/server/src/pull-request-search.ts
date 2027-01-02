import type { GitHubRemote } from '@harness/contracts/github-links'
import type { ThreadId } from '@harness/contracts/ids'
import type { PullRequestHold } from '@harness/contracts/pull-request'
import type { PullRequestMatch, PullRequestMatches } from '@harness/contracts/pull-request-search'
import { Cache, Clock, Effect, Exit, Result, Semaphore } from 'effect'

import { repositoryKey } from './checkout-refs.ts'
import { GitHubPullRequests } from './github-pull-requests.ts'
import { primaryRepository } from './primary-remote.ts'
import { pullRequestMatch } from './pull-request-match.ts'
import type { PullRequestSync } from './pull-request-sync.ts'
import { shownPullRequests } from './thread-pull-requests.ts'

export type PullRequestSearch = {
  readonly thread: ThreadId | null
  readonly folder: string
  readonly query: string
}

type Lookup = GitHubRemote & { readonly query: string }

type Answer = {
  readonly hold: PullRequestHold | null
  readonly pullRequests: ReadonlyArray<PullRequestMatch>
}

const capacity = 128

const held = (hold: PullRequestHold): Answer => ({ hold, pullRequests: [] })

const freshness = (exit: Exit.Exit<Answer>) =>
  Exit.isSuccess(exit) && exit.value.hold === null ? '30 seconds' : '5 seconds'

export const makePullRequestSearch = Effect.fnUntraced(function* (sync: PullRequestSync) {
  const github = yield* GitHubPullRequests
  const permits = yield* Semaphore.make(2)

  const renamed = (asked: GitHubRemote, current: GitHubRemote) => {
    if (repositoryKey(asked) !== repositoryKey(current)) {
      sync.repositories.renamed(sync.repositories.state(asked), current)
    }
  }

  const lookup = Effect.fnUntraced(function* ({ owner, name, query }: Lookup) {
    const limit = sync.reads.limited(yield* Clock.currentTimeMillis)

    if (limit !== null) {
      return held(limit)
    }

    const repository = { owner, name }
    const result = yield* Effect.result(permits.withPermit(github.search(repository, query)))

    if (Result.isFailure(result)) {
      const { hold } = result.failure

      sync.reads.held(hold, yield* Clock.currentTimeMillis)

      return held(hold)
    }

    renamed(repository, result.success.repository)

    return { hold: null, pullRequests: result.success.pullRequests }
  })

  const answers = yield* Cache.makeWith(lookup, { capacity, timeToLive: freshness })

  const linkedTo = (thread: ThreadId | null) => {
    const checkout = thread === null ? undefined : sync.checkouts.find(thread)

    return checkout === undefined
      ? []
      : shownPullRequests(checkout, sync.store).map(({ pullRequest }) =>
          pullRequestMatch({ ...pullRequest, author: null }),
        )
  }

  return Effect.fnUntraced(function* ({ thread, folder, query }: PullRequestSearch) {
    const found = yield* primaryRepository(folder)
    const linked = linkedTo(thread)

    if (found === null) {
      return { repository: null, hold: null, pullRequests: [], linked } satisfies PullRequestMatches
    }

    const { owner, name } = sync.repositories.canonical(found)
    const answer = yield* Cache.get(answers, { owner, name, query })

    return { repository: { owner, name }, ...answer, linked } satisfies PullRequestMatches
  })
})
