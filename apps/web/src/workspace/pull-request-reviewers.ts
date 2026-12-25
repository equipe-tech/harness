import type { PullRequestDetail } from '@harness/contracts/pull-request-detail'

type Reviewer = PullRequestDetail['reviewers'][number]

const reviewOrder = ['ChangesRequested', 'Approved', 'Requested'] as const

const latest = (times: ReadonlyArray<number>) => Math.max(...times)

const outdated = ({ activity }: PullRequestDetail, { name, state }: Reviewer) => {
  const reviews = activity.flatMap((entry) =>
    entry._tag === 'Review' && entry.author === name && entry.state === state ? [entry.at] : [],
  )

  const commits = activity.flatMap((entry) => (entry._tag === 'Commit' ? [entry.at] : []))

  return reviews.length > 0 && latest(reviews) < latest(commits)
}

export const reviewerRows = (detail: PullRequestDetail) =>
  detail.reviewers
    .map((reviewer) => ({ ...reviewer, outdated: outdated(detail, reviewer) }))
    .toSorted((left, right) => reviewOrder.indexOf(left.state) - reviewOrder.indexOf(right.state))
