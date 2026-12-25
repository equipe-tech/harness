import type { PullRequestDetail } from '@harness/contracts/pull-request-detail'

const reviewOrder = ['ChangesRequested', 'Approved', 'Requested'] as const

export const reviewerRows = ({ reviewers, pullRequest }: PullRequestDetail) =>
  reviewers
    .map(({ name, state, commit, teamAvatar }) => ({
      name,
      state,
      teamAvatar,
      outdated: commit !== undefined && commit !== pullRequest.head,
    }))
    .toSorted((left, right) => reviewOrder.indexOf(left.state) - reviewOrder.indexOf(right.state))
