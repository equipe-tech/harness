import type { PullRequest, PullRequestStatus } from '@harness/contracts/pull-request'
import { pullRequestStatus, pullRequestStatuses } from '@harness/contracts/pull-request-status'
import type {
  KnownPullRequest,
  PullRequestReport,
  PullRequestWait,
} from '@harness/contracts/thread-watch'

type End = Exclude<PullRequestReport['end'], 'timedOut'>

type Finding = { readonly end: End; readonly status: PullRequestStatus['kind'] }

type Candidate = {
  readonly cause: string
  readonly head: string
  readonly checks: string
  readonly since: number
}

export type Judgment = {
  readonly known: KnownPullRequest
  readonly candidate?: Candidate | undefined
}

type Judged = { readonly judgment: Judgment; readonly found?: Finding }

const confirmation = 20_000

const headBlockers = new Set<PullRequestStatus['kind']>([
  'ChecksFailing',
  'ChecksCancelled',
  'ApprovalNeeded',
])

const blockerKinds = new Set<PullRequestStatus['kind']>([
  ...headBlockers,
  'Conflict',
  'ChangesRequested',
  'Unresolved',
  'Draft',
  'BlockedBelow',
  'Behind',
])

const blockersOf = (pullRequest: PullRequest): KnownPullRequest['blockers'] =>
  pullRequest.queue === null
    ? pullRequestStatuses(pullRequest).flatMap(({ kind, count = 1 }) =>
        blockerKinds.has(kind) ? [{ kind, count }] : [],
      )
    : []

export const knownPullRequest = (pullRequest: PullRequest): KnownPullRequest => {
  const { id, head, dequeuedAt } = pullRequest

  return {
    ...(id !== undefined && { id }),
    head,
    blockers: blockersOf(pullRequest),
    ...(dequeuedAt !== undefined && { dequeuedAt }),
  }
}

const remembered = (known: KnownPullRequest, pullRequest: PullRequest): KnownPullRequest => {
  const current = new Map(blockersOf(pullRequest).map(({ kind, count }) => [kind, count]))
  const moved = known.head !== pullRequest.head

  return {
    ...known,
    head: pullRequest.head,
    blockers: known.blockers.flatMap(({ kind, count }) => {
      const now = current.get(kind)

      return now === undefined || (moved && headBlockers.has(kind))
        ? []
        : [{ kind, count: Math.min(count, now) }]
    }),
  }
}

const checksFinding = (pullRequest: PullRequest): Finding | undefined => {
  const { checks, checkRuns, checksIncomplete, merge } = pullRequest
  const status = pullRequestStatus(pullRequest).kind

  if (checksIncomplete) {
    return undefined
  }

  if (checks === 'None') {
    return merge === 'Conflict' ? { end: 'blocked', status } : undefined
  }

  if (checkRuns.length === 0 || checkRuns.some(({ state }) => state === 'Pending')) {
    return undefined
  }

  return { end: checks === 'Failing' ? 'checksFailed' : 'checksPassed', status }
}

const mergeFinding = (pullRequest: PullRequest, known: KnownPullRequest): Finding | undefined => {
  const { queue, dequeuedAt } = pullRequest

  if (queue !== null) {
    return undefined
  }

  if (dequeuedAt !== undefined && dequeuedAt !== known.dequeuedAt) {
    return { end: 'leftQueue', status: pullRequestStatus(pullRequest).kind }
  }

  const counts = new Map(known.blockers.map(({ kind, count }) => [kind, count]))
  const added = blockersOf(pullRequest).find(({ kind, count }) => count > (counts.get(kind) ?? 0))

  return added && { end: 'blocked', status: added.kind }
}

const signature = (checkRuns: PullRequest['checkRuns']) =>
  JSON.stringify(checkRuns.map(({ id, name, state }) => `${id ?? name} ${state}`).toSorted())

const candidateOf = (
  { end, status }: Finding,
  { head, checkRuns, observedAt }: PullRequest,
  previous: Candidate | undefined,
): Candidate => {
  const checks = end === 'checksPassed' || end === 'checksFailed' ? signature(checkRuns) : ''

  const cause = end === 'blocked' ? status : end

  return previous?.cause === cause && previous.head === head && previous.checks === checks
    ? previous
    : { cause, head, checks, since: observedAt }
}

export const judgePullRequest = (
  until: PullRequestWait['until'],
  judgment: Judgment,
  pullRequest: PullRequest,
): Judged => {
  const { state, observedAt } = pullRequest

  if (state === 'Merged') {
    return { judgment, found: { end: 'merged', status: 'Merged' } }
  }

  if (state === 'Closed') {
    return { judgment, found: { end: 'closed', status: 'Closed' } }
  }

  const known = remembered(judgment.known, pullRequest)

  const finding = until === 'checks' ? checksFinding(pullRequest) : mergeFinding(pullRequest, known)

  if (finding === undefined) {
    return { judgment: { known } }
  }

  const candidate = candidateOf(finding, pullRequest, judgment.candidate)

  return {
    judgment: { known, candidate },
    ...(observedAt - candidate.since >= confirmation && { found: finding }),
  }
}
