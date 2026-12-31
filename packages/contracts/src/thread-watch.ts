import { Schema } from 'effect'

import { RoomId } from './ids.ts'
import {
  CommitId,
  NodeId,
  PullRequestHold,
  PullRequestStatus,
  PullRequestTarget,
} from './pull-request.ts'

const day = 86_400

export const CheckTarget = Schema.Struct({
  kind: Schema.Literal('check'),
  command: Schema.NonEmptyString.check(Schema.isMaxLength(8192), Schema.isPattern(/\S/)),
  interval: Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3600 })),
})

export type CheckTarget = typeof CheckTarget.Type

export const WatchTimeout = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 * day }))

export const PullRequestCondition = Schema.Literals(['checks', 'merged'])

const statusKind = PullRequestStatus.fields.kind

const KnownPullRequest = Schema.Struct({
  id: Schema.optionalKey(NodeId),
  head: CommitId,
  blockers: Schema.Array(Schema.Struct({ kind: statusKind, count: Schema.Natural })),
  dequeuedAt: Schema.optionalKey(Schema.Natural),
})

export type KnownPullRequest = typeof KnownPullRequest.Type

const PullRequestWait = Schema.Struct({
  kind: Schema.Literal('pullRequest'),
  ...PullRequestTarget.fields,
  until: PullRequestCondition,
  known: KnownPullRequest,
})

export type PullRequestWait = typeof PullRequestWait.Type

export const RoomCondition = Schema.Literals(['mention', 'post'])

const WatchTarget = Schema.Union([
  CheckTarget,
  PullRequestWait,
  Schema.Struct({ kind: Schema.Literal('room'), room: RoomId, until: RoomCondition }),
])

export const WatchResult = Schema.Literals(['met', 'failed', 'broken', 'timedOut'])

export const PullRequestReading = Schema.Struct({
  ...PullRequestTarget.fields,
  until: PullRequestCondition,
  head: Schema.optionalKey(CommitId),
  status: Schema.optionalKey(statusKind),
  failed: Schema.Natural,
  failedChecks: Schema.Array(Schema.String),
  unreadable: Schema.optionalKey(PullRequestHold.fields.reason),
})

export type PullRequestReading = typeof PullRequestReading.Type

export const PullRequestReport = Schema.Struct({
  ...PullRequestReading.fields,
  end: Schema.Literals([
    'merged',
    'closed',
    'leftQueue',
    'blocked',
    'checksPassed',
    'checksFailed',
    'timedOut',
  ]),
})

export type PullRequestReport = typeof PullRequestReport.Type

export const WatchReport = Schema.Struct({
  result: WatchResult,
  output: Schema.String,
  pullRequest: Schema.optionalKey(PullRequestReport),
  room: Schema.optionalKey(Schema.Struct({ posts: Schema.Natural })),
})

export type WatchReport = typeof WatchReport.Type

const WatchOutcome = Schema.Struct({
  ...WatchReport.fields,
  exitCode: Schema.optionalKey(Schema.Int),
  finishedAt: Schema.Natural,
})

export type WatchOutcome = typeof WatchOutcome.Type

export const ThreadWatch = Schema.Struct({
  target: WatchTarget,
  startedAt: Schema.Natural,
  deadline: Schema.Natural,
  outcome: Schema.optionalKey(WatchOutcome),
})

export type ThreadWatch = typeof ThreadWatch.Type
