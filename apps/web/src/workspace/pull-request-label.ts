import type {
  PullRequestBadge,
  PullRequestHold,
  PullRequestStatus,
} from '@harness/contracts/pull-request'

import type { IconName } from '#components/Icon'

import { counted } from './count-label.ts'

export type Tone = 'Ready' | 'Failed' | 'Waiting' | 'Running' | 'Progress' | 'Merged' | 'Quiet'

type State = PullRequestBadge['state']

export const stateNames: Record<State, string> = {
  Draft: 'Draft',
  Open: 'Open',
  Merged: 'Merged',
  Closed: 'Closed',
}

const stateIcons: Record<State, IconName> = {
  Draft: 'pullRequestDraft',
  Open: 'pullRequest',
  Merged: 'pullRequestMerged',
  Closed: 'pullRequestClosed',
}

type StateMark = {
  readonly icon: IconName
  readonly tone: Tone
  readonly text: string
}

const stateTones: Record<State, Tone> = {
  Draft: 'Quiet',
  Open: 'Ready',
  Merged: 'Merged',
  Closed: 'Failed',
}

export const stateMark = (state: State, { kind }: PullRequestStatus): StateMark => {
  const queued = state === 'Open' && kind === 'Queued'

  return {
    icon: stateIcons[state],
    tone: queued ? 'Waiting' : stateTones[state],
    text: queued ? 'Queued' : stateNames[state],
  }
}

type StatusLook = {
  readonly tone: Tone
  readonly text: string
  readonly dot: 'Attention' | 'Progress' | null
}

const quiet = (tone: Tone, text: string): StatusLook => ({ tone, text, dot: null })

const attention = (tone: Tone, text: string): StatusLook => ({ tone, text, dot: 'Attention' })

const looks: Record<PullRequestStatus['kind'], StatusLook> = {
  Merged: quiet('Merged', stateNames.Merged),
  Closed: quiet('Failed', stateNames.Closed),
  Conflict: attention('Failed', 'Conflicts'),
  ChecksFailing: attention('Failed', 'Checks failing'),
  ChecksCancelled: attention('Failed', 'Checks cancelled'),
  ApprovalNeeded: attention('Waiting', 'Checks awaiting approval'),
  ChangesRequested: attention('Waiting', 'Changes requested'),
  Unresolved: attention('Waiting', 'Unresolved comments'),
  Draft: quiet('Quiet', stateNames.Draft),
  BlockedBelow: attention('Waiting', 'Blocked below'),
  Queued: quiet('Waiting', 'In the merge queue'),
  Behind: quiet('Waiting', 'Behind base'),
  ChecksRunning: { tone: 'Running', text: 'Checks running', dot: 'Progress' },
  ReviewRequired: quiet('Waiting', 'Review required'),
  BlockedByRules: quiet('Quiet', 'Blocked by repository rules'),
  CheckingMerge: quiet('Quiet', 'Checking mergeability'),
  Ready: quiet('Ready', 'Ready'),
}

export const statusIcons: Record<PullRequestStatus['kind'], IconName> = {
  Merged: stateIcons.Merged,
  Closed: stateIcons.Closed,
  Conflict: 'alert',
  ChecksFailing: 'remove',
  ChecksCancelled: 'remove',
  ApprovalNeeded: 'alert',
  ChangesRequested: 'alert',
  Unresolved: 'thought',
  Draft: stateIcons.Draft,
  BlockedBelow: 'stack',
  Queued: stateIcons.Open,
  Behind: 'branch',
  ChecksRunning: 'issueOpen',
  ReviewRequired: 'alert',
  BlockedByRules: 'lock',
  CheckingMerge: 'circle',
  Ready: 'circleCheck',
}

const countedTexts: Partial<Record<PullRequestStatus['kind'], (count: number) => string>> = {
  ChecksFailing: (count) => `${counted(count, 'check')} failing`,
  ChecksCancelled: (count) => `${counted(count, 'check')} cancelled`,
  ApprovalNeeded: (count) => `${counted(count, 'check')} awaiting approval`,
  Unresolved: (count) => counted(count, 'unresolved comment'),
}

export const statusLook = ({ kind, count = 0, blocker }: PullRequestStatus): StatusLook => {
  const look = looks[kind]

  if (blocker !== undefined) {
    return { ...look, text: `Blocked by #${blocker}` }
  }

  return { ...look, text: (count > 0 && countedTexts[kind]?.(count)) || look.text }
}

export const restackLook: Pick<StatusLook, 'tone' | 'text'> = {
  tone: 'Progress',
  text: 'Restack needed',
}

export const badgeStack = ({ stack }: PullRequestBadge) =>
  stack === undefined || stack.size < 2 ? undefined : `${stack.position}/${stack.size}`

export const badgeLabel = ({ number, state, status, stack, stale, others }: PullRequestBadge) => {
  const { text } = statusLook(status)

  return [
    `PR #${number}`,
    stateNames[state].toLowerCase(),
    stack !== undefined && stack.size > 1 && `${stack.position} of ${stack.size} in stack`,
    text !== stateNames[state] && `${text.charAt(0).toLowerCase()}${text.slice(1)}`,
    stale && 'last known state',
    others > 0 && `${others} more linked`,
  ]
    .filter(Boolean)
    .join(', ')
}

export const holdText = (
  { reason, until, reserved }: PullRequestHold,
  observedAt: number | undefined,
  time: (at: number) => string,
) => {
  if (reserved && until !== null) {
    return `Automatic updates are paused until ${time(until)} because the GitHub API limit is almost used up. Refresh still works.`
  }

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
