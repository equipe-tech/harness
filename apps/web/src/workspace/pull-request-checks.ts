import type { PullRequest, PullRequestCheck } from '@harness/contracts/pull-request'

import type { IconName } from '#components/Icon'

import { counted } from './count-label.ts'

type CheckKind =
  | NonNullable<PullRequestCheck['reason']>
  | 'Failing'
  | 'Running'
  | 'Passing'
  | 'Skipped'

type CheckLook = {
  readonly icon: IconName
  readonly tone: 'Failed' | 'Waiting' | 'Running' | 'Ready' | 'Quiet'
  readonly word: string
  readonly label: string
}

const looks: Record<CheckKind, CheckLook> = {
  Failing: { icon: 'remove', tone: 'Failed', word: 'failing', label: 'Failed' },
  Cancelled: { icon: 'remove', tone: 'Quiet', word: 'cancelled', label: 'Cancelled' },
  ActionRequired: {
    icon: 'alert',
    tone: 'Waiting',
    word: 'awaiting approval',
    label: 'Awaiting approval',
  },
  Running: { icon: 'issueOpen', tone: 'Running', word: 'running', label: 'Running' },
  Queued: { icon: 'circle', tone: 'Quiet', word: 'queued', label: 'Queued' },
  Passing: { icon: 'circleCheck', tone: 'Ready', word: 'passed', label: 'Passed' },
  Skipped: { icon: 'issueNotPlanned', tone: 'Quiet', word: 'skipped', label: 'Skipped' },
}

const kindOrder = [
  'Failing',
  'Cancelled',
  'ActionRequired',
  'Running',
  'Queued',
  'Passing',
  'Skipped',
] as const

export const checkKind = ({ state, reason }: PullRequestCheck): CheckKind =>
  reason ?? (state === 'Pending' ? 'Running' : state)

export const checkLook = (check: PullRequestCheck) => looks[checkKind(check)]

export const rankedChecks = (checkRuns: ReadonlyArray<PullRequestCheck>) =>
  checkRuns.toSorted(
    (left, right) => kindOrder.indexOf(checkKind(left)) - kindOrder.indexOf(checkKind(right)),
  )

export const needsAttention = ({ state }: PullRequestCheck) =>
  state === 'Failing' || state === 'Pending'

export const checkTally = (checkRuns: ReadonlyArray<PullRequestCheck>) =>
  kindOrder.flatMap((kind) => {
    const count = checkRuns.filter((check) => checkKind(check) === kind).length

    return count === 0 ? [] : [{ tone: looks[kind].tone, text: `${count} ${looks[kind].word}` }]
  })

export const checkCounts = ({ checkRuns }: Pick<PullRequest, 'checkRuns'>) => {
  const count = (wanted: PullRequestCheck['state']) =>
    checkRuns.filter(({ state }) => state === wanted).length

  const failing = count('Failing')
  const pending = count('Pending')
  const passed = count('Passing')

  return { failing, pending, passed, ran: failing + pending + passed }
}

export const pendingNote = ({ checkRuns }: Pick<PullRequest, 'checkRuns'>) => {
  const pending = checkRuns.filter(({ state }) => state === 'Pending')
  const queued = pending.filter((check) => checkKind(check) === 'Queued').length
  const running = pending.length - queued

  if (pending.length === 0) {
    return undefined
  }

  if (running === 0) {
    return `${counted(queued, 'check')} queued`
  }

  return `${counted(running, 'check')} running${queued === 0 ? '' : `, ${queued} queued`}`
}

const failingWord = (checkRuns: ReadonlyArray<PullRequestCheck>) => {
  const [kind, ...others] = new Set(
    checkRuns.flatMap((check) => (check.state === 'Failing' ? [checkKind(check)] : [])),
  )

  return looks[kind === undefined || others.length > 0 ? 'Failing' : kind].word
}

export const checksLabel = (pullRequest: Pick<PullRequest, 'checkRuns'>) => {
  const { failing, pending, passed, ran } = checkCounts(pullRequest)

  if (ran === 0) {
    return 'No checks'
  }

  if (failing > 0) {
    return `${failing} of ${counted(ran, 'check')} ${failingWord(pullRequest.checkRuns)}`
  }

  if (pending > 0) {
    return `${passed} of ${counted(ran, 'check')} passed`
  }

  return `${ran > 1 ? 'All ' : ''}${counted(ran, 'check')} passed`
}

export const passedNote = (pullRequest: Pick<PullRequest, 'checkRuns'>) => {
  const { ran, passed } = checkCounts(pullRequest)

  return ran === passed && ran > 0 ? `${counted(ran, 'check')} passed` : checksLabel(pullRequest)
}
