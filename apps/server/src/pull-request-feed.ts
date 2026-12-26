import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { GitHubRemote } from '@harness/contracts/github-links'
import type { ThreadId } from '@harness/contracts/ids'
import { activePullRequest } from '@harness/contracts/pull-request'
import type { PullRequest, PullRequestHold } from '@harness/contracts/pull-request'
import { Clock, Effect, Result, String as Str } from 'effect'

import type { PullRequestSync } from './pull-request-sync.ts'
import type { PullRequestFeed, WantedPullRequest } from './pull-request-wait.ts'
import { currentPullRequest, shownPullRequests } from './thread-pull-requests.ts'

const refused = (message: string) => new ToolFailure({ message })

const unreadable = (subject: string, hold: PullRequestHold | null) =>
  refused(
    `Could not read ${subject} from GitHub${hold ? ` (${Str.noCase(hold.reason)})` : ''}. Try again later.`,
  )

export const makePullRequestFeed = (sync: PullRequestSync): PullRequestFeed => {
  const holdOf = (repository: GitHubRemote, now: number) =>
    sync.reads.limit(now) ?? sync.repositories.holdOf([repository], now)

  const checkoutOf = (thread: ThreadId) =>
    sync.checkouts
      .checkout(thread)
      .pipe(Effect.mapError(() => refused('Could not read the checkout of this thread.')))

  const onBranch = Effect.fnUntraced(function* (thread: ThreadId) {
    const complete = Result.isSuccess(yield* Effect.result(sync.refresh(thread)))
    const checkout = yield* checkoutOf(thread)

    const [found, ...others] = shownPullRequests(checkout, sync.store)
      .filter(({ current, pullRequest }) => current && activePullRequest(pullRequest))
      .map(({ pullRequest }) => pullRequest)

    if (others.length > 0) {
      return yield* refused('The current branch has several open pull requests. Pass number.')
    }

    if (found) {
      return found
    }

    const now = yield* Clock.currentTimeMillis
    const repository = checkout.head?.repository

    return yield* complete || !repository
      ? refused('The current branch has no open pull request. Pass number.')
      : unreadable('the pull request of the current branch', holdOf(repository, now))
  })

  const repositoryOf = Effect.fnUntraced(function* (thread: ThreadId, named: string | undefined) {
    const [owner, name] = named?.split('/') ?? []

    if (owner !== undefined && name !== undefined) {
      return { owner, name }
    }

    const { head } = yield* checkoutOf(thread)

    return (
      head?.repository ??
      (yield* refused('This checkout has no GitHub repository. Pass repository as "owner/name".'))
    )
  })

  const numbered = Effect.fnUntraced(function* (
    thread: ThreadId,
    number: number,
    named: string | undefined,
  ): Effect.fn.Return<PullRequest, ToolFailure> {
    const repository = yield* repositoryOf(thread, named)
    const target = { ...repository, number }
    const label = `${repository.owner}/${repository.name}#${number}`

    const answer = yield* sync
      .lookup(target)
      .pipe(Effect.mapError(() => refused('Could not save the pull request.')))

    const saved = Result.isSuccess(answer)
      ? answer.success.pullRequests.get(number)
      : sync.store.observation(target)

    if (saved) {
      return currentPullRequest(saved, sync.store) ?? saved
    }

    return yield* Result.isSuccess(answer)
      ? refused(`${label} is not a pull request. Pass repository if it belongs to another one.`)
      : unreadable(label, answer.failure.hold)
  })

  return {
    find: (thread, { number, repository }: WantedPullRequest) => {
      if (number !== undefined) {
        return numbered(thread, number, repository)
      }

      return repository === undefined
        ? onBranch(thread)
        : Effect.fail(refused('Pass number with repository.'))
    },
    read: (target, now) => ({
      pullRequest: currentPullRequest(target, sync.store),
      hold: holdOf(target, now),
    }),
    follow: (target, changed) =>
      Effect.andThen(sync.audience.listen(changed), sync.audience.awaiting(target)),
  }
}
