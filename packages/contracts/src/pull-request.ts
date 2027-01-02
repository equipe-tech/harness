import { Schema, Struct } from 'effect'
import { Rpc } from 'effect/rpc'

import { GitHubRemote } from './github-links.ts'
import { GitHubSegment } from './github-repositories.ts'
import { ThreadId } from './ids.ts'
import { WorkspaceError } from './workspace-error.ts'

const PullRequestNumber = Schema.Int.check(Schema.isGreaterThan(0))

export const CommitId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/u))

export const PullRequestTarget = Schema.Struct({
  owner: GitHubSegment,
  name: GitHubSegment,
  number: PullRequestNumber,
})

export type PullRequestTarget = typeof PullRequestTarget.Type

export const PullRequestState = Schema.Literals(['Draft', 'Open', 'Merged', 'Closed'])

const ChecksState = Schema.Literals(['None', 'Pending', 'Passing', 'Failing'])

export const MergeMethod = Schema.Literals(['Merge', 'Squash', 'Rebase'])

export type MergeMethod = typeof MergeMethod.Type

export const NodeId = Schema.String.check(Schema.isPattern(/^[\w=-]{1,200}$/u))

const PullRequestCheck = Schema.Struct({
  id: Schema.optionalKey(NodeId),
  name: Schema.NonEmptyString,
  state: Schema.Literals(['Pending', 'Passing', 'Failing', 'Skipped']),
  url: Schema.NullOr(Schema.String),
  reason: Schema.optionalKey(Schema.Literals(['Queued', 'Cancelled', 'ActionRequired'])),
  summary: Schema.optionalKey(Schema.String),
  seconds: Schema.optionalKey(Schema.Natural),
})

export type PullRequestCheck = typeof PullRequestCheck.Type

const PullRequestQueue = Schema.NullOr(Schema.Struct({ position: Schema.NullOr(Schema.Natural) }))

export const PullRequestLayer = Schema.Struct({
  number: PullRequestNumber,
  title: Schema.String,
  url: Schema.String,
  state: PullRequestState,
  branch: Schema.NonEmptyString,
  headRepository: Schema.NullOr(GitHubRemote),
  head: CommitId,
  checks: ChecksState,
  review: Schema.Literals(['None', 'Required', 'ChangesRequested', 'Approved']),
  unresolved: Schema.Natural,
  merge: Schema.Literals(['Unknown', 'Clean', 'Conflict', 'Behind', 'Blocked']),
  checkRuns: Schema.optionalKey(Schema.Array(PullRequestCheck)),
  queue: Schema.optionalKey(PullRequestQueue),
  observedAt: Schema.optionalKey(Schema.Number),
})

export type PullRequestLayer = typeof PullRequestLayer.Type

export const PullRequestStack = Schema.Struct({
  source: Schema.Literals(['Native', 'Inferred']),
  number: Schema.optionalKey(PullRequestNumber),
  base: Schema.NonEmptyString,
  position: PullRequestNumber,
  layers: Schema.NonEmptyArray(PullRequestLayer),
})

export type PullRequestStack = typeof PullRequestStack.Type

export const PullRequest = Schema.Struct({
  ...PullRequestTarget.fields,
  ...PullRequestLayer.fields,
  base: Schema.NonEmptyString,
  checkRuns: Schema.Array(PullRequestCheck),
  additions: Schema.Natural,
  deletions: Schema.Natural,
  changedFiles: Schema.Natural,
  updatedAt: Schema.Number,
  mergedAt: Schema.optionalKey(Schema.Natural),
  dequeuedAt: Schema.optionalKey(Schema.Natural),
  checksIncomplete: Schema.optionalKey(Schema.Literal(true)),
  id: Schema.optionalKey(NodeId),
  observedAt: Schema.Number,
  stack: Schema.NullOr(PullRequestStack),
  queue: PullRequestQueue,
  usesQueue: Schema.Boolean,
  canMerge: Schema.Boolean,
  methods: Schema.Array(MergeMethod),
})

export type PullRequest = typeof PullRequest.Type

export const PullRequestStatus = Schema.Struct({
  kind: Schema.Literals([
    'Merged',
    'Closed',
    'Conflict',
    'ChecksFailing',
    'ChecksCancelled',
    'ApprovalNeeded',
    'ChangesRequested',
    'Unresolved',
    'Draft',
    'BlockedBelow',
    'Queued',
    'Behind',
    'ChecksRunning',
    'ReviewRequired',
    'BlockedByRules',
    'CheckingMerge',
    'Ready',
  ]),
  count: Schema.optionalKey(Schema.Natural),
  blocker: Schema.optionalKey(PullRequestNumber),
})

export type PullRequestStatus = typeof PullRequestStatus.Type

export const FollowedPullRequest = Schema.Struct({
  ...PullRequestTarget.fields,
  title: Schema.String,
  state: PullRequestState,
  status: PullRequestStatus,
  stale: Schema.Boolean,
  diff: Schema.optionalKey(Schema.Struct({ additions: Schema.Natural, deletions: Schema.Natural })),
})

export type FollowedPullRequest = typeof FollowedPullRequest.Type

export const PullRequestBadge = Schema.Struct({
  id: ThreadId,
  number: PullRequestNumber,
  state: PullRequestState,
  status: PullRequestStatus,
  stale: Schema.Boolean,
  stack: Schema.optionalKey(
    Schema.Struct({ position: PullRequestNumber, size: PullRequestNumber }),
  ),
  others: Schema.Natural,
})

export type PullRequestBadge = typeof PullRequestBadge.Type

export const LegacyPullRequestBadge = Schema.Struct({
  ...Struct.omit(PullRequestBadge.fields, ['status']),
  checks: ChecksState,
  attention: Schema.NullOr(Schema.Literals(['Conflict', 'Checks', 'Review', 'Below'])),
  review: PullRequestLayer.fields.review,
  merge: PullRequestLayer.fields.merge,
  failing: Schema.Natural,
  running: Schema.Natural,
  passed: Schema.Natural,
  blocker: Schema.NullOr(PullRequestNumber),
})

export type LegacyPullRequestBadge = typeof LegacyPullRequestBadge.Type

export const CheckoutChanges = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      path: Schema.NonEmptyString,
      state: Schema.Literals([
        'Added',
        'Modified',
        'Deleted',
        'Renamed',
        'Untracked',
        'Conflicted',
      ]),
    }),
  ),
  total: Schema.Natural,
  additions: Schema.Natural,
  deletions: Schema.Natural,
  published: Schema.Boolean,
  ahead: Schema.Natural,
  behind: Schema.Natural,
})

export type CheckoutChanges = typeof CheckoutChanges.Type

export const PullRequestHold = Schema.Struct({
  reason: Schema.Literals(['MissingCli', 'SignedOut', 'RateLimited', 'Refused', 'Offline']),
  until: Schema.NullOr(Schema.Number),
  reserved: Schema.optionalKey(Schema.Literal(true)),
})

export type PullRequestHold = typeof PullRequestHold.Type

export const LinkedPullRequest = Schema.Struct({
  source: Schema.Literals(['Branch', 'Manual']),
  current: Schema.Boolean,
  pullRequest: PullRequest,
  restack: Schema.NullOr(Schema.Literals(['BelowMerged', 'BelowMoved'])),
  layerThreads: Schema.Array(Schema.Struct({ number: PullRequestNumber, thread: ThreadId })),
})

export type LinkedPullRequest = typeof LinkedPullRequest.Type

export const ThreadEnvironment = Schema.Struct({
  id: ThreadId,
  cwd: Schema.NonEmptyString,
  worktree: Schema.Boolean,
  branch: Schema.NullOr(Schema.String),
  repository: Schema.NullOr(GitHubRemote),
  changes: Schema.NullOr(CheckoutChanges),
  diffRevision: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
  pullRequests: Schema.Array(LinkedPullRequest),
  checked: Schema.Boolean,
  merge: Schema.NullOr(
    Schema.Struct({
      number: PullRequestNumber,
      state: Schema.Literals(['Running', 'Failed']),
      detail: Schema.optionalKey(Schema.String),
    }),
  ),
  hold: Schema.NullOr(PullRequestHold),
})

export type ThreadEnvironment = typeof ThreadEnvironment.Type

export class PullRequestError extends Schema.TaggedError<PullRequestError>()('PullRequestError', {
  reason: Schema.Literals(['Changed', 'Refused', 'Unsupported']),
  detail: Schema.String,
}) {}

export const MergePullRequest = Schema.Struct({
  id: ThreadId,
  target: PullRequestTarget,
  base: Schema.NonEmptyString,
  method: Schema.optionalKey(MergeMethod),
  head: CommitId,
  queued: Schema.Boolean,
})

export type MergePullRequest = typeof MergePullRequest.Type

export const MergeOutcome = Schema.Literals(['Merged', 'Queued', 'Started'])

export type MergeOutcome = typeof MergeOutcome.Type

const ActionError = Schema.Union([WorkspaceError, PullRequestError])

export const pullRequestRpcs = [
  Rpc.make('RefreshThreadEnvironment', { payload: { id: ThreadId }, error: WorkspaceError }),
  Rpc.make('LinkPullRequest', {
    payload: { id: ThreadId, target: PullRequestTarget },
    error: ActionError,
  }),
  Rpc.make('UnlinkPullRequest', {
    payload: { id: ThreadId, target: PullRequestTarget },
    error: WorkspaceError,
  }),
  Rpc.make('MarkPullRequestReady', {
    payload: { id: ThreadId, target: PullRequestTarget, head: CommitId },
    error: ActionError,
  }),
  Rpc.make('MergePullRequest', {
    payload: MergePullRequest,
    success: MergeOutcome,
    error: ActionError,
  }),
] as const

export const pullRequestLiveRpcs = [
  Rpc.make('WatchPullRequests', {
    success: Schema.Array(LegacyPullRequestBadge),
    error: WorkspaceError,
    stream: true,
  }),
  Rpc.make('WatchPullRequestStatuses', {
    success: Schema.Array(PullRequestBadge),
    error: WorkspaceError,
    stream: true,
  }),
  Rpc.make('WatchFollowedPullRequests', {
    success: Schema.Array(FollowedPullRequest),
    error: WorkspaceError,
    stream: true,
  }),
  Rpc.make('WatchThreadEnvironment', {
    payload: { id: ThreadId, watchDiff: Schema.optionalKey(Schema.Boolean) },
    success: ThreadEnvironment,
    error: WorkspaceError,
    stream: true,
  }),
] as const

export const activePullRequest = ({ state }: Pick<PullRequestLayer, 'state'>) =>
  state === 'Open' || state === 'Draft'

const layerNeedsWork = ({ state, merge, checks, review, unresolved }: PullRequestLayer) =>
  state === 'Draft' ||
  merge === 'Conflict' ||
  checks === 'Failing' ||
  review === 'ChangesRequested' ||
  unresolved > 0

export const openLayersBelow = ({ stack }: Pick<PullRequest, 'stack'>) =>
  stack === null ? [] : stack.layers.slice(0, stack.position - 1).filter(activePullRequest)

export const blockingLayer = (pullRequest: Pick<PullRequest, 'stack'>) =>
  openLayersBelow(pullRequest).find(layerNeedsWork)
