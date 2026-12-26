import { blockingLayer, openLayersBelow } from './pull-request.ts'
import type { PullRequest, PullRequestLayer, PullRequestStatus } from './pull-request.ts'

type PullRequestFacts = Pick<
  PullRequest,
  | 'state'
  | 'checks'
  | 'checkRuns'
  | 'review'
  | 'unresolved'
  | 'merge'
  | 'queue'
  | 'usesQueue'
  | 'stack'
>

type LandingLayer = Pick<PullRequestLayer, 'checks' | 'review' | 'merge'>

type Rule = (facts: PullRequestFacts) => PullRequestStatus | false

const landing = (facts: PullRequestFacts): ReadonlyArray<LandingLayer> =>
  facts.stack?.source === 'Native' ? [...openLayersBelow(facts), facts] : [facts]

const lands = (facts: PullRequestFacts, applies: (layer: LandingLayer) => boolean) =>
  landing(facts).some(applies)

const failingChecks: Rule = ({ checks, checkRuns }) => {
  if (checks !== 'Failing') {
    return false
  }

  const failing = checkRuns.filter(({ state }) => state === 'Failing')
  const [reason, ...others] = new Set(failing.map((run) => run.reason))
  const shared = others.length === 0 ? reason : undefined
  const count = failing.length

  switch (shared) {
    case 'ActionRequired':
      return { kind: 'ApprovalNeeded', count }
    case 'Cancelled':
      return { kind: 'ChecksCancelled', count }
    default:
      return { kind: 'ChecksFailing', count }
  }
}

const blockedBelow: Rule = (facts) => {
  const blocker = blockingLayer(facts)

  return blocker !== undefined && { kind: 'BlockedBelow', blocker: blocker.number }
}

const rules: ReadonlyArray<Rule> = [
  ({ state }) => state === 'Merged' && { kind: 'Merged' },
  ({ state }) => state === 'Closed' && { kind: 'Closed' },
  ({ merge }) => merge === 'Conflict' && { kind: 'Conflict' },
  failingChecks,
  ({ review }) => review === 'ChangesRequested' && { kind: 'ChangesRequested' },
  ({ unresolved }) => unresolved > 0 && { kind: 'Unresolved', count: unresolved },
  ({ state }) => state === 'Draft' && { kind: 'Draft' },
  blockedBelow,
  ({ queue }) => queue !== null && { kind: 'Queued' },
  (facts) =>
    !facts.usesQueue && lands(facts, ({ merge }) => merge === 'Behind') && { kind: 'Behind' },
  (facts) => lands(facts, ({ checks }) => checks === 'Pending') && { kind: 'ChecksRunning' },
  (facts) => lands(facts, ({ review }) => review === 'Required') && { kind: 'ReviewRequired' },
  (facts) =>
    !facts.usesQueue &&
    lands(facts, ({ merge }) => merge === 'Blocked') && { kind: 'BlockedByRules' },
  (facts) => lands(facts, ({ merge }) => merge === 'Unknown') && { kind: 'CheckingMerge' },
]

export const pullRequestStatuses = (facts: PullRequestFacts): ReadonlyArray<PullRequestStatus> =>
  rules.flatMap((rule) => rule(facts) || [])

export const pullRequestStatus = (facts: PullRequestFacts): PullRequestStatus =>
  pullRequestStatuses(facts)[0] ?? { kind: 'Ready' }

export const stackLayerStatus = (
  { stack, usesQueue }: Pick<PullRequest, 'stack' | 'usesQueue'>,
  layer: PullRequestLayer,
): PullRequestStatus => {
  const index = stack?.layers.findIndex(({ number }) => number === layer.number) ?? -1
  const placed = stack === null || index < 0 ? null : { ...stack, position: index + 1 }

  return pullRequestStatus({ checkRuns: [], queue: null, ...layer, usesQueue, stack: placed })
}
