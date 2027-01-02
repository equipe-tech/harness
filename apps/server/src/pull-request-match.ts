import { pullRequestLabel, pullRequestTextLength } from '@harness/contracts/pull-request-mention'
import type { PullRequestMatch } from '@harness/contracts/pull-request-search'

import { clippedText } from './clipped-text.ts'

const fitted = (text: string) => clippedText(text, pullRequestTextLength)

export const pullRequestMatch = (match: PullRequestMatch): PullRequestMatch => ({
  owner: match.owner,
  name: match.name,
  number: match.number,
  title: fitted(match.title.trim() || pullRequestLabel(match)),
  branch: fitted(match.branch),
  base: fitted(match.base),
  state: match.state,
  author: match.author,
  updatedAt: match.updatedAt,
})
