import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { GitHubRemote } from './github-links.ts'
import { MentionScope } from './mention-sources.ts'
import { PullRequestMention } from './pull-request-mention.ts'
import { PullRequestHold } from './pull-request.ts'
import { WorkspaceError } from './workspace-error.ts'

export const PullRequestQuery = Schema.String.check(
  Schema.isMaxLength(100),
  Schema.isPattern(/^(?:[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*)?$/u),
)

export const SearchPullRequests = Schema.Struct({ scope: MentionScope, query: PullRequestQuery })

export const PullRequestMatch = Schema.Struct({
  ...PullRequestMention.fields,
  author: Schema.NullOr(Schema.String),
  updatedAt: Schema.Number,
})

export type PullRequestMatch = typeof PullRequestMatch.Type

export const PullRequestMatches = Schema.Struct({
  repository: Schema.NullOr(GitHubRemote),
  hold: Schema.NullOr(PullRequestHold),
  pullRequests: Schema.Array(PullRequestMatch),
  linked: Schema.Array(PullRequestMatch),
})

export type PullRequestMatches = typeof PullRequestMatches.Type

export const SearchPullRequestsRpc = Rpc.make('SearchPullRequests', {
  payload: SearchPullRequests,
  success: PullRequestMatches,
  error: WorkspaceError,
})
