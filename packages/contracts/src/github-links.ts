import { Schema } from 'effect'

import { GitHubSegment } from './github-repositories.ts'

const repository = { owner: GitHubSegment, name: GitHubSegment }

const ItemNumber = Schema.Int.check(Schema.isGreaterThan(0))

const NodeId = Schema.Int.check(Schema.isGreaterThan(0))

const CommitSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,40}$/u))

export const GitHubRemote = Schema.Struct(repository)

export type GitHubRemote = typeof GitHubRemote.Type

export const GitHubSubject = Schema.TaggedUnion({
  IssueComment: { id: NodeId },
  ReviewComment: { id: NodeId },
  Review: { id: NodeId },
  Commit: { sha: CommitSha },
})

export type GitHubSubject = typeof GitHubSubject.Type

export const GitHubTarget = Schema.TaggedUnion({
  Item: { ...repository, number: ItemNumber, subject: Schema.optionalKey(GitHubSubject) },
  Commit: { ...repository, sha: CommitSha },
})

export type GitHubTarget = typeof GitHubTarget.Type

export const GitHubActor = Schema.Struct({
  login: Schema.String,
  avatarUrl: Schema.NullOr(Schema.String),
})

const itemStates = {
  Issue: {
    number: ItemNumber,
    state: Schema.Literals(['Open', 'Completed', 'NotPlanned']),
  },
  PullRequest: {
    number: ItemNumber,
    state: Schema.Literals(['Open', 'Draft', 'Merged', 'Closed']),
  },
}

export const GitHubPreview = Schema.Struct({
  repository: Schema.String,
  item: Schema.TaggedUnion({ ...itemStates, Commit: { sha: CommitSha } }),
  entry: Schema.Struct({
    action: Schema.Literals([
      'Opened',
      'Commented',
      'Approved',
      'RequestedChanges',
      'Reviewed',
      'Committed',
    ]),
    author: Schema.NullOr(GitHubActor),
    at: Schema.Number,
    text: Schema.String,
  }),
  checkedAt: Schema.Number,
})

export type GitHubPreview = typeof GitHubPreview.Type

const largestGraphQLInteger = 2_147_483_647

export const GitHubItemTarget = Schema.Struct({
  ...repository,
  number: ItemNumber.check(Schema.isLessThanOrEqualTo(largestGraphQLInteger)),
})

export type GitHubItemTarget = typeof GitHubItemTarget.Type

export const gitHubItemLimit = 50

export const GitHubItemTargets = Schema.Array(GitHubItemTarget).check(
  Schema.isMaxLength(gitHubItemLimit),
)

export const GitHubItemStatus = Schema.Struct({
  item: Schema.TaggedUnion(itemStates),
  title: Schema.String,
  author: Schema.NullOr(GitHubActor),
  openedAt: Schema.Number,
  pull: Schema.NullOr(
    Schema.Struct({
      checks: Schema.Literals(['None', 'Pending', 'Passing', 'Failing']),
      review: Schema.Literals(['None', 'Required', 'ChangesRequested', 'Approved']),
      conflict: Schema.Boolean,
      queued: Schema.Boolean,
      additions: Schema.Natural,
      deletions: Schema.Natural,
      changedFiles: Schema.Natural,
    }),
  ),
  checkedAt: Schema.Number,
})

export type GitHubItemStatus = typeof GitHubItemStatus.Type
