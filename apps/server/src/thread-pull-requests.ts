import type { ThreadId } from '@harness/contracts/ids'
import {
  activePullRequest,
  blockingLayer,
  pullRequestAttention,
} from '@harness/contracts/pull-request'
import type {
  LinkedPullRequest,
  PullRequest,
  PullRequestBadge,
  PullRequestLayer,
  PullRequestTarget,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'

import type { CheckoutRead } from './checkout-changes.ts'
import { repositoryKey } from './checkout-refs.ts'
import type { Merge } from './pull-request-reads.ts'
import type { SavedLink } from './pull-request-store.ts'
import type { ThreadCheckout } from './thread-checkouts.ts'

type ShownPullRequest = {
  readonly source: SavedLink['source']
  readonly current: boolean
  readonly pullRequest: PullRequest
}

export type SavedPullRequests = {
  readonly links: (id: ThreadId) => ReadonlyMap<string, SavedLink>
  readonly observation: (target: PullRequestTarget) => PullRequest | undefined
}

const currentBranch = ({ head, branch }: ThreadCheckout) => head?.headBranch ?? branch

export const linkable = (pullRequest: PullRequest, head: string | null) =>
  activePullRequest(pullRequest) || pullRequest.head === head

const rankOf = (link: SavedLink, pullRequest: PullRequest, branch: string | null) => {
  if (branch !== null && (pullRequest.branch === branch || link.branch === branch)) {
    return 0
  }

  return link.source === 'Manual' ? 1 : 2
}

const pushesTo = (
  { head }: ThreadCheckout,
  { branch, headRepository }: Pick<PullRequestLayer, 'branch' | 'headRepository'>,
) =>
  head?.headBranch === branch &&
  head.repository !== null &&
  headRepository !== null &&
  repositoryKey(head.repository) === repositoryKey(headRepository)

const placed = (link: SavedLink, pullRequest: PullRequest, checkout: ThreadCheckout) => {
  const branch = currentBranch(checkout)
  const rank = rankOf(link, pullRequest, branch)
  const active = activePullRequest(pullRequest)

  if (rank === 2 && link.source === 'Branch' && branch !== null && !active) {
    return []
  }

  const current = pushesTo(checkout, pullRequest)

  const order = [
    -rank,
    rank === 1 ? 0 : Number(active),
    Number(current),
    rank === 0 ? pullRequest.updatedAt : link.linkedAt,
  ]

  return [{ source: link.source, current, pullRequest, order }]
}

export const shownPullRequests = (
  checkout: ThreadCheckout,
  saved: SavedPullRequests,
): ReadonlyArray<ShownPullRequest> =>
  [...saved.links(checkout.id).values()]
    .flatMap((link) => {
      const pullRequest = saved.observation(link)

      return link.dismissed === 1 || pullRequest === undefined
        ? []
        : placed(link, pullRequest, checkout)
    })
    .toSorted((left, right) => {
      const different = left.order.findIndex((value, index) => value !== right.order[index])

      return (right.order[different] ?? 0) - (left.order[different] ?? 0)
    })
    .map(({ source, current, pullRequest }) => ({ source, current, pullRequest }))

const landed = (commit: string | null, current: boolean, pullRequest: PullRequest) =>
  current && pullRequest.state === 'Merged' && pullRequest.head === commit

export const landedCheckout = (checkout: ThreadCheckout, snapshots: ReadonlyArray<PullRequest>) =>
  checkout.head?.remoteRef === null &&
  snapshots.some((snapshot) =>
    landed(checkout.head?.head ?? null, pushesTo(checkout, snapshot), snapshot),
  )

export const unlandedChanges = (
  read: CheckoutRead | null,
  shown: ReadonlyArray<ShownPullRequest>,
): ThreadEnvironment['changes'] => {
  if (read === null) {
    return null
  }

  const { commit, ...changes } = read

  const merged = shown.some(({ current, pullRequest }) => landed(commit, current, pullRequest))

  return merged ? { ...changes, ahead: 0 } : changes
}

export const badgeOf = (
  id: ThreadId,
  [primary, ...others]: ReadonlyArray<ShownPullRequest>,
  stale: boolean,
): ReadonlyArray<PullRequestBadge> => {
  if (primary === undefined) {
    return []
  }

  const { pullRequest } = primary
  const { number, state, checks, review, merge, stack, checkRuns } = pullRequest

  const ran = (wanted: PullRequest['checkRuns'][number]['state']) =>
    checkRuns.filter((run) => run.state === wanted).length

  return [
    {
      id,
      number,
      state,
      checks,
      attention: pullRequestAttention(pullRequest),
      review,
      merge,
      failing: ran('Failing'),
      running: ran('Pending'),
      passed: ran('Passing'),
      blocker: blockingLayer(pullRequest)?.number ?? null,
      stale,
      ...(stack && { stack: { position: stack.position, size: stack.layers.length } }),
      others: others.length,
    },
  ]
}

export const reachablePullRequest = (
  shown: ReadonlyArray<ShownPullRequest>,
  target: PullRequestTarget,
) =>
  shown.some(
    ({ pullRequest }) =>
      repositoryKey(pullRequest) === repositoryKey(target) &&
      (pullRequest.number === target.number ||
        pullRequest.stack?.layers.some(({ number }) => number === target.number) === true),
  )

export const mergeConcerns = (merge: Merge, shown: ReadonlyArray<ShownPullRequest>) =>
  shown.some(
    ({ pullRequest }) =>
      merge.repository === repositoryKey(pullRequest) &&
      (merge.number === pullRequest.number ||
        pullRequest.stack?.layers.some(({ number }) => number === merge.number) === true),
  )

export const shownMerge = (
  merges: ReadonlyArray<Merge>,
  shown: ReadonlyArray<ShownPullRequest>,
): ThreadEnvironment['merge'] => {
  const found = merges.find((merge) => mergeConcerns(merge, shown))

  if (found === undefined) {
    return null
  }

  const { number, state, detail } = found

  return { number, state, ...(detail !== undefined && { detail }) }
}

export const layerThreads = (
  checkout: ThreadCheckout,
  { stack }: PullRequest,
  checkouts: ReadonlyArray<ThreadCheckout>,
): LinkedPullRequest['layerThreads'] => {
  const neighbors = checkouts
    .filter(
      (other) =>
        other.coordinator === null &&
        other.archivedAt === null &&
        other.project === checkout.project,
    )
    .toSorted(
      (left, right) =>
        Number(right.id === checkout.id) - Number(left.id === checkout.id) ||
        (right.activeAt ?? 0) - (left.activeAt ?? 0),
    )

  return (stack?.layers ?? []).flatMap((layer) => {
    const found = neighbors.find((other) => pushesTo(other, layer))

    return found === undefined ? [] : [{ number: layer.number, thread: found.id }]
  })
}
