import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { GitHubRemote } from '@harness/contracts/github-links'
import type { ThreadId } from '@harness/contracts/ids'
import { activePullRequest } from '@harness/contracts/pull-request'
import type { PullRequest, PullRequestHold } from '@harness/contracts/pull-request'
import { Effect, Result, String as Str } from 'effect'

import type { PullRequestSync } from './pull-request-sync.ts'
import type { PullRequestFeed, WantedPullRequest } from './pull-request-wait.ts'
import type { ThreadCheckout } from './thread-checkouts.ts'
import { currentPullRequest, pushesTo } from './thread-pull-requests.ts'

const refused = (message: string) => new ToolFailure({ message })

const unreadCheckout = () => refused('Could not read the checkout of this thread.')

const unreadable = (subject: string, hold: PullRequestHold | null) =>
  refused(
    `Could not read ${subject} from GitHub${hold ? ` (${Str.noCase(hold.reason)})` : ''}. Try again later.`,
  )

const read = <A>(lookup: Effect.Effect<A, unknown>) =>
  Effect.mapError(lookup, () => refused('Could not save the pull request.'))

const onlyOpen = (checkout: ThreadCheckout, matches: ReadonlyArray<PullRequest>) => {
  const [found, ...others] = matches.filter(
    (pullRequest) => activePullRequest(pullRequest) && pushesTo(checkout, pullRequest),
  )

  if (others.length > 0) {
    return refused('The current branch has several open pull requests. Pass number.')
  }

  return found
    ? Effect.succeed(found)
    : refused('The current branch has no open pull request. Pass number.')
}

export const makePullRequestFeed = (sync: PullRequestSync): PullRequestFeed => {
  const holdOf = (repository: GitHubRemote, now: number) =>
    sync.reads.limit(now) ?? sync.repositories.holdOf([repository], now)

  const checkoutOf = (thread: ThreadId) => sync.rescan(thread).pipe(Effect.mapError(unreadCheckout))

  const shown = (found: PullRequest) => currentPullRequest(found, sync.store) ?? found

  const onBranch = Effect.fnUntraced(function* (thread: ThreadId) {
    const checkout = yield* checkoutOf(thread)
    const { repository, headBranch } = checkout?.head ?? {}

    if (!checkout || !repository || headBranch === undefined) {
      return yield* refused('This checkout has no branch on GitHub. Pass number.')
    }

    const answer = yield* read(sync.lookupBranch(repository, headBranch))

    if (Result.isFailure(answer)) {
      return yield* unreadable('the pull request of the current branch', answer.failure.hold)
    }

    const matches = answer.success.branches.get(headBranch)

    if (!matches) {
      return yield* refused('Could not read every pull request of the current branch. Pass number.')
    }

    return shown(yield* onlyOpen(checkout, matches))
  })

  const repositoryOf = Effect.fnUntraced(function* (thread: ThreadId, named: string | undefined) {
    const [owner, name] = named?.split('/') ?? []

    if (owner !== undefined && name !== undefined) {
      return { owner, name }
    }

    const checkout = yield* checkoutOf(thread)

    return (
      checkout?.head?.repository ??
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

    const answer = yield* read(sync.lookup(target))

    if (Result.isFailure(answer)) {
      return yield* unreadable(label, answer.failure.hold)
    }

    const found = answer.success.pullRequests.get(number)

    return found
      ? shown(found)
      : yield* refused(
          `${label} is not a pull request. Pass repository if it belongs to another one.`,
        )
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
    read: (target, now) => {
      const canonical = sync.canonical(target)

      return {
        pullRequest: currentPullRequest(canonical, sync.store),
        partial: sync.reads.partial(canonical),
        hold: holdOf(canonical, now),
      }
    },
    follow: (thread, target, changed) =>
      Effect.andThen(sync.audience.listen(changed), sync.audience.awaiting(thread, target)),
  }
}
