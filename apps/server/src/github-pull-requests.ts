import type { GitHubRemote } from '@harness/contracts/github-links'
import type {
  MergeOutcome,
  MergePullRequest,
  PullRequest,
  PullRequestError,
  PullRequestHold,
  PullRequestTarget,
} from '@harness/contracts/pull-request'
import { Context, Data, Effect, Layer } from 'effect'

import { gitHubTransport } from './github-graphql.ts'
import type { GitHubFailure } from './github-graphql.ts'
import { pullRequestReader } from './pull-request-lookup.ts'
import { pullRequestWrites } from './pull-request-merge.ts'

export class PullRequestHostFailure extends Data.TaggedError('PullRequestHostFailure')<{
  readonly hold: PullRequestHold
}> {}

type PullRequestQuery = {
  readonly branches: ReadonlyArray<string>
  readonly numbers: ReadonlyArray<number>
}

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
    readonly observe: (
      repository: GitHubRemote,
      query: PullRequestQuery,
    ) => Effect.Effect<PullRequestObservations, PullRequestHostFailure>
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

        return {
          observe: (repository, query) =>
            Effect.mapError(reader.observe(repository, query), hostFailure),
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
