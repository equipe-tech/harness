import type { ThreadId } from '@harness/contracts/ids'
import { activePullRequest } from '@harness/contracts/pull-request'
import type {
  LinkedPullRequest,
  PullRequestBadge,
  PullRequestStack,
} from '@harness/contracts/pull-request'

import { environmentOf, pullRequestKey } from './pull-request-state.ts'
import type { PullRequestPanel } from './pull-request-state.ts'
import type { WorkerPanel } from './worker-panel.ts'

type StackGroup = Pick<PullRequestStack, 'layers' | 'base'> & {
  readonly linked: LinkedPullRequest
}

const uncoveredLayers = (
  { layers, base }: PullRequestStack,
  covers: (number: number) => boolean,
): Pick<PullRequestStack, 'layers' | 'base'> | undefined => {
  const [first, ...rest] = layers.filter(({ number }) => !covers(number))

  return (
    first && {
      layers: [first, ...rest],
      base: layers[layers.indexOf(first) - 1]?.branch ?? base,
    }
  )
}

const currentFirst = (left: LinkedPullRequest, right: LinkedPullRequest) =>
  Number(right.current) - Number(left.current)

const activeFirst = (left: LinkedPullRequest, right: LinkedPullRequest) =>
  Number(activePullRequest(right.pullRequest)) - Number(activePullRequest(left.pullRequest))

export const groupedPullRequests = (pullRequests: ReadonlyArray<LinkedPullRequest>) => {
  const covered = new Set<string>()
  const stacks: Array<StackGroup> = []

  for (const linked of pullRequests.toSorted(currentFirst)) {
    const { stack, owner, name } = linked.pullRequest

    if (stack === null || stack.layers.length < 2) {
      continue
    }

    const keyOf = (number: number) => pullRequestKey({ owner, name, number })
    const listed = uncoveredLayers(stack, (number) => covered.has(keyOf(number)))

    if (listed === undefined) {
      continue
    }

    stacks.push({ linked, ...listed })

    for (const { number } of listed.layers) {
      covered.add(keyOf(number))
    }
  }

  const single = pullRequests
    .filter(({ pullRequest }) => !covered.has(pullRequestKey(pullRequest)))
    .toSorted(activeFirst)

  return { stacks, single, count: covered.size + single.length }
}

type PanelState = {
  readonly workerPanel: WorkerPanel
  readonly pullRequests: PullRequestPanel
  readonly pullRequestBadges: Readonly<Record<string, PullRequestBadge>>
}

const badgedCount = (badge: PullRequestBadge | undefined) =>
  badge === undefined ? 0 : Math.max(badge.stack?.size ?? 1, badge.others + 1)

export const pullRequestCount = ({ pullRequests, pullRequestBadges }: PanelState, id: ThreadId) => {
  const environment = environmentOf(pullRequests, id)?.value

  return environment
    ? groupedPullRequests(environment.pullRequests).count
    : badgedCount(pullRequestBadges[id])
}

export const listsPullRequests = (state: PanelState, id: ThreadId) =>
  state.workerPanel.view === 'Pulls' && pullRequestCount(state, id) > 1
