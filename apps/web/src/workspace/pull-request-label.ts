import { activePullRequest } from '@harness/contracts/pull-request'
import type { PullRequestBadge, PullRequestHold } from '@harness/contracts/pull-request'

import type { IconName } from '#components/Icon'

import { counted } from './count-label.ts'

type State = PullRequestBadge['state']

export const stateNames: Record<State, string> = {
  Draft: 'Draft',
  Open: 'Open',
  Merged: 'Merged',
  Closed: 'Closed',
}

export const stateIcons: Record<State, IconName> = {
  Draft: 'pullRequestDraft',
  Open: 'pullRequest',
  Merged: 'pullRequestMerged',
  Closed: 'pullRequestClosed',
}

const attentionWords: Record<NonNullable<PullRequestBadge['attention']>, string> = {
  Conflict: 'has conflicts',
  Checks: 'checks failed',
  Review: 'review needs a reply',
  Below: 'blocked by a layer below',
}

const pendingChecks = ({ checks, state }: PullRequestBadge) =>
  checks === 'Pending' && activePullRequest({ state })

export const badgeDot = (badge: PullRequestBadge) =>
  badge.attention ?? (pendingChecks(badge) ? 'Pending' : null)

export const badgeStack = ({ stack }: PullRequestBadge) =>
  stack === undefined || stack.size < 2 ? undefined : `${stack.position}/${stack.size}`

export const badgeLabel = (badge: PullRequestBadge) => {
  const { number, state, stack, attention, others } = badge

  return [
    `PR #${number}`,
    stateNames[state].toLowerCase(),
    stack !== undefined && stack.size > 1 && `${stack.position} of ${stack.size} in stack`,
    attention === null ? pendingChecks(badge) && 'checks running' : attentionWords[attention],
    others > 0 && `${others} more linked`,
  ]
    .filter(Boolean)
    .join(', ')
}

const attentionStatus = ({ attention, review, failing, blocker }: PullRequestBadge) => {
  switch (attention) {
    case 'Conflict':
      return { tone: 'Failed', text: 'Conflicts' } as const
    case 'Checks':
      return { tone: 'Failed', text: `${counted(failing, 'check')} failing` } as const
    case 'Review':
      return {
        tone: 'Waiting',
        text: review === 'ChangesRequested' ? 'Changes requested' : 'Unresolved comments',
      } as const
    case 'Below':
      return {
        tone: 'Waiting',
        text: blocker === null ? 'Blocked below' : `Blocked by #${blocker}`,
      } as const
    case null:
      return undefined
  }
}

export const badgeAttention = (badge: PullRequestBadge) =>
  badge.stale ? undefined : attentionStatus(badge)

export const holdText = (
  { reason, until }: PullRequestHold,
  observedAt: number | undefined,
  time: (at: number) => string,
) => {
  switch (reason) {
    case 'MissingCli':
      return 'Install the GitHub CLI on the server to read pull requests.'
    case 'SignedOut':
      return 'Sign in to GitHub in Settings.'
    case 'RateLimited':
      return until === null
        ? 'Rate limited by GitHub. Harness will try again.'
        : `Rate limited until ${time(until)}.`
    case 'Refused':
      return 'GitHub refused the request. Check that your account can read this repository.'
    case 'Offline':
      return observedAt === undefined
        ? 'GitHub is unreachable. Harness will try again.'
        : `GitHub is unreachable. Showing the last state from ${time(observedAt)}.`
  }
}
