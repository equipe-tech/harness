import { Schema } from 'effect'

import { PullRequestState, PullRequestTarget } from './pull-request.ts'

export const pullRequestTextLength = 256

const PullRequestText = Schema.NonEmptyString.check(Schema.isMaxLength(pullRequestTextLength))

export const PullRequestMention = Schema.Struct({
  ...PullRequestTarget.fields,
  title: PullRequestText,
  branch: PullRequestText,
  base: PullRequestText,
  state: PullRequestState,
})

export type PullRequestMention = typeof PullRequestMention.Type

export const pullRequestLabel = ({ number }: Pick<PullRequestTarget, 'number'>) => `#${number}`

export const pullRequestUrl = ({ owner, name, number }: PullRequestTarget) =>
  `https://github.com/${owner}/${name}/pull/${number}`
