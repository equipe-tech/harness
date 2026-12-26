import { blockingLayer } from '@harness/contracts/pull-request'
import type {
  LegacyPullRequestBadge,
  PullRequest,
  PullRequestBadge,
  PullRequestStatus,
} from '@harness/contracts/pull-request'
import { Struct } from 'effect'

const attentions: Partial<
  Record<PullRequestStatus['kind'], NonNullable<LegacyPullRequestBadge['attention']>>
> = {
  Conflict: 'Conflict',
  ChecksFailing: 'Checks',
  ChecksCancelled: 'Checks',
  ApprovalNeeded: 'Checks',
  ChangesRequested: 'Review',
  Unresolved: 'Review',
  BlockedBelow: 'Below',
}

export const legacyBadge = (
  { status, ...badge }: PullRequestBadge,
  pullRequest: PullRequest,
): LegacyPullRequestBadge => {
  const ran = (wanted: PullRequest['checkRuns'][number]['state']) =>
    pullRequest.checkRuns.filter(({ state }) => state === wanted).length

  return {
    ...badge,
    ...Struct.pick(pullRequest, ['checks', 'review', 'merge']),
    attention: attentions[status.kind] ?? null,
    failing: ran('Failing'),
    running: ran('Pending'),
    passed: ran('Passing'),
    blocker: blockingLayer(pullRequest)?.number ?? null,
  }
}
