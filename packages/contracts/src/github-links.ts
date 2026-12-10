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

const GitHubActor = Schema.Struct({
  login: Schema.String,
  avatarUrl: Schema.NullOr(Schema.String),
})

export const GitHubPreview = Schema.Struct({
  repository: Schema.String,
  item: Schema.TaggedUnion({
    Issue: {
      number: ItemNumber,
      state: Schema.Literals(['Open', 'Completed', 'NotPlanned']),
    },
    PullRequest: {
      number: ItemNumber,
      state: Schema.Literals(['Open', 'Draft', 'Merged', 'Closed']),
    },
    Commit: { sha: CommitSha },
  }),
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
