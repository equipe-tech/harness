import { reservesQuota } from '@harness/contracts/github-connection'
import type { GitHubRemote } from '@harness/contracts/github-links'
import type {
  MergeOutcome,
  MergePullRequest,
  PullRequest,
  PullRequestError,
  PullRequestHold,
  PullRequestTarget,
} from '@harness/contracts/pull-request'
import type {
  DiffFiles,
  PullRequestChange,
  PullRequestDetail,
} from '@harness/contracts/pull-request-detail'
import { Context, Data, Effect, Layer } from 'effect'

import { gitHubTransport } from './github-graphql.ts'
import type { GitHubFailure } from './github-graphql.ts'
import { pullRequestSearch } from './github-pull-request-search.ts'
import type { FoundPullRequests } from './github-pull-request-search.ts'
import { pullRequestChanges } from './pull-request-changes.ts'
import { pullRequestDetails } from './pull-request-detail.ts'
import { pullRequestFiles } from './pull-request-files.ts'
import { pullRequestReader } from './pull-request-lookup.ts'
import type { ObserveQuery } from './pull-request-lookup.ts'
import { pullRequestWrites } from './pull-request-merge.ts'

export class PullRequestHostFailure extends Data.TaggedError('PullRequestHostFailure')<{
  readonly hold: PullRequestHold
}> {}

export type PullRequestObservations = {
  readonly repository: GitHubRemote
  readonly defaultBranch: string
  readonly parent: GitHubRemote | null
  readonly branches: ReadonlyMap<string, ReadonlyArray<PullRequest>>
  readonly pullRequests: ReadonlyMap<number, PullRequest>
}

export type MergeStart = {
  readonly outcome: MergeOutcome
  readonly completion?: Effect.Effect<
    Exclude<MergeOutcome, 'Started'>,
    PullRequestError | PullRequestHostFailure
  >
}

const hostFailure = ({ hold }: GitHubFailure) => new PullRequestHostFailure({ hold })

const failAsHost = (failure: GitHubFailure) => Effect.fail(hostFailure(failure))

export class GitHubPullRequests extends Context.Service<
  GitHubPullRequests,
  {
    readonly reserve: (now: number) => PullRequestHold | null
    readonly confirmAccount: Effect.Effect<void>
    readonly observe: (
      repository: GitHubRemote,
      query: ObserveQuery,
    ) => Effect.Effect<PullRequestObservations, PullRequestHostFailure>
    readonly detail: (
      target: PullRequestTarget,
    ) => Effect.Effect<PullRequestDetail, PullRequestError | PullRequestHostFailure>
    readonly files: (target: PullRequestTarget) => Effect.Effect<DiffFiles, PullRequestHostFailure>
    readonly search: (
      repository: GitHubRemote,
      query: string,
    ) => Effect.Effect<FoundPullRequests, PullRequestHostFailure>
    readonly change: (
      target: PullRequestTarget,
      change: PullRequestChange,
    ) => Effect.Effect<void, PullRequestError | PullRequestHostFailure>
    readonly markReady: (
      target: PullRequestTarget,
      head: string,
    ) => Effect.Effect<void, PullRequestError | PullRequestHostFailure>
    readonly merge: (
      request: Omit<MergePullRequest, 'id'>,
    ) => Effect.Effect<MergeStart, PullRequestError | PullRequestHostFailure>
  }
>()('@harness/server/GitHubPullRequests') {
  static readonly make = (command: string) =>
    Layer.effect(
      GitHubPullRequests,
      Effect.gen(function* () {
        const transport = yield* gitHubTransport(command)
        const reader = pullRequestReader(transport)
        const writes = pullRequestWrites(transport, reader)
        const detail = pullRequestDetails(transport, reader)
        const files = pullRequestFiles(transport)
        const search = pullRequestSearch(transport)
        const change = pullRequestChanges(transport)

        return {
          confirmAccount: transport.confirmAccount,
          reserve: (now) => {
            const quota = transport.quota()

            return quota !== undefined && reservesQuota(quota, now)
              ? { reason: 'RateLimited', until: quota.resetsAt, reserved: true }
              : null
          },
          observe: (repository, query) =>
            Effect.mapError(reader.observe(repository, query), hostFailure),
          detail: (target) => detail(target).pipe(Effect.catchTag('GitHubFailure', failAsHost)),
          files: (target) => Effect.mapError(files(target), hostFailure),
          search: (repository, query) => Effect.mapError(search(repository, query), hostFailure),
          change: (target, requested) =>
            change(target, requested).pipe(Effect.catchTag('GitHubFailure', failAsHost)),
          markReady: (target, head) =>
            writes.markReady(target, head).pipe(Effect.catchTag('GitHubFailure', failAsHost)),
          merge: (request) =>
            writes.merge(request).pipe(
              Effect.catchTag('GitHubFailure', failAsHost),
              Effect.map((start) =>
                'completion' in start
                  ? {
                      outcome: start.outcome,
                      completion: start.completion.pipe(
                        Effect.catchTag('GitHubFailure', failAsHost),
                      ),
                    }
                  : start,
              ),
            ),
        }
      }),
    )

  static readonly layer = GitHubPullRequests.make('gh')
}
