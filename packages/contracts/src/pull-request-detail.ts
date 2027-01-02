import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ThreadId } from './ids.ts'
import { SearchPullRequestsRpc } from './pull-request-search.ts'
import {
  CommitId,
  MergeMethod,
  NodeId,
  PullRequest,
  PullRequestError,
  PullRequestTarget,
} from './pull-request.ts'
import { WorkspaceError } from './workspace-error.ts'

export const pullRequestTextLimit = 60_000

const PullRequestText = Schema.NonEmptyString.check(Schema.isMaxLength(pullRequestTextLimit))

const Login = Schema.String.check(Schema.isPattern(/^[\w-]{1,100}$/u))

const LineNumber = Schema.Int.check(Schema.isGreaterThan(0))

const Author = Schema.NullOr(Schema.String)

const PullRequestComment = Schema.Struct({
  id: Schema.String,
  author: Author,
  body: Schema.String,
  at: Schema.Number,
})

const ReviewState = Schema.Literals(['Approved', 'ChangesRequested', 'Commented'])

export const PullRequestActivity = Schema.TaggedUnion({
  Comment: PullRequestComment.fields,
  Review: { ...PullRequestComment.fields, state: ReviewState },
  Conversation: {
    id: NodeId,
    path: Schema.String,
    line: Schema.NullOr(LineNumber),
    resolved: Schema.Boolean,
    outdated: Schema.Boolean,
    comments: Schema.NonEmptyArray(PullRequestComment),
    omitted: Schema.Natural,
    at: Schema.Number,
  },
  Commit: { id: Schema.String, author: Author, headline: Schema.String, at: Schema.Number },
})

export type PullRequestActivity = typeof PullRequestActivity.Type

export const PullRequestDetail = Schema.Struct({
  pullRequest: PullRequest,
  author: Author,
  createdAt: Schema.Number,
  body: Schema.String,
  ended: Schema.NullOr(Schema.Struct({ by: Author, at: Schema.Number })),
  behindBy: Schema.NullOr(Schema.Natural),
  reviewers: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      state: Schema.Literals(['Approved', 'ChangesRequested', 'Requested']),
      commit: Schema.optionalKey(CommitId),
      teamAvatar: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
  suggested: Schema.Array(Login),
  comments: Schema.Natural,
  openConversations: Schema.Natural,
  activity: Schema.Array(PullRequestActivity),
  omitted: Schema.Boolean,
  autoMerge: Schema.NullOr(Schema.Struct({ method: MergeMethod })),
  canAutoMerge: Schema.Boolean,
  canReopen: Schema.Boolean,
  canDeleteBranch: Schema.Boolean,
  avatars: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})

export type PullRequestDetail = typeof PullRequestDetail.Type

export const DiffFile = Schema.Struct({
  path: Schema.NonEmptyString,
  previousPath: Schema.optionalKey(Schema.NonEmptyString),
  state: Schema.Literals(['Added', 'Modified', 'Deleted', 'Renamed']),
  additions: Schema.Natural,
  deletions: Schema.Natural,
  patch: Schema.NullOr(Schema.String),
  viewed: Schema.optionalKey(Schema.Boolean),
})

export type DiffFile = typeof DiffFile.Type

export const DiffFiles = Schema.Struct({
  base: Schema.String,
  head: Schema.NullOr(CommitId),
  files: Schema.Array(DiffFile),
  total: Schema.Natural,
})

export type DiffFiles = typeof DiffFiles.Type

export const PullRequestChange = Schema.TaggedUnion({
  Comment: { body: PullRequestText },
  Reply: { conversation: NodeId, body: PullRequestText },
  Resolve: { conversation: NodeId, resolved: Schema.Boolean },
  LineComment: {
    path: Schema.NonEmptyString,
    from: LineNumber,
    to: LineNumber,
    side: Schema.Literals(['Before', 'After']),
    head: CommitId,
    body: PullRequestText,
  },
  RequestReview: { login: Login },
  AutoMerge: { method: Schema.NullOr(MergeMethod), head: CommitId },
  Reopen: {},
  DeleteBranch: { head: CommitId },
  View: { path: Schema.NonEmptyString, viewed: Schema.Boolean },
})

export type PullRequestChange = typeof PullRequestChange.Type

const subject = { id: ThreadId, target: PullRequestTarget }

const error = Schema.Union([WorkspaceError, PullRequestError])

export const pullRequestDetailRpcs = [
  Rpc.make('GetPullRequestDetail', { payload: subject, success: PullRequestDetail, error }),
  Rpc.make('GetPullRequestFiles', { payload: subject, success: DiffFiles, error }),
  Rpc.make('GetCheckoutFiles', {
    payload: { id: ThreadId },
    success: DiffFiles,
    error: WorkspaceError,
  }),
  Rpc.make('ChangePullRequest', { payload: { ...subject, change: PullRequestChange }, error }),
  SearchPullRequestsRpc,
] as const
