import type { ThreadId } from '@harness/contracts/ids'
import { activePullRequest, pullRequestAttention } from '@harness/contracts/pull-request'
import type {
  LinkedPullRequest,
  PullRequest,
  PullRequestBadge,
  PullRequestTarget,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'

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

const pushedHere = (link: SavedLink, pullRequest: PullRequest, checkout: ThreadCheckout) => {
  const branch = currentBranch(checkout)

  if (branch === null) {
    return false
  }

  if (link.source === 'Branch') {
    return link.branch === branch
  }

  const repository = checkout.head?.repository ?? null

  return (
    pullRequest.branch === branch &&
    repository !== null &&
    repositoryKey(repository) === repositoryKey(pullRequest)
  )
}

const placed = (link: SavedLink, pullRequest: PullRequest, branch: string | null) => {
  const rank = rankOf(link, pullRequest, branch)
  const active = activePullRequest(pullRequest)

  if (rank === 2 && link.source === 'Branch' && branch !== null && !active) {
    return []
  }

  const order = [
    -rank,
    rank === 1 ? 0 : Number(active),
    rank === 0 ? pullRequest.updatedAt : link.linkedAt,
  ]

  return [{ source: link.source, pullRequest, order }]
}

export const shownPullRequests = (
  checkout: ThreadCheckout,
  saved: SavedPullRequests,
): ReadonlyArray<ShownPullRequest> => {
  const branch = currentBranch(checkout)

  return [...saved.links(checkout.id).values()]
    .flatMap((link) => {
      const pullRequest = saved.observation(link)

      return link.dismissed === 1 || pullRequest === undefined
        ? []
        : placed(link, pullRequest, branch).map((entry) => ({
            ...entry,
            current: pushedHere(link, pullRequest, checkout),
          }))
    })
    .toSorted((left, right) => {
      const different = left.order.findIndex((value, index) => value !== right.order[index])

      return (right.order[different] ?? 0) - (left.order[different] ?? 0)
    })
    .map(({ source, current, pullRequest }) => ({ source, current, pullRequest }))
}

export const unlandedChanges = (
  changes: ThreadEnvironment['changes'],
  { head }: ThreadCheckout,
  shown: ReadonlyArray<ShownPullRequest>,
): ThreadEnvironment['changes'] => {
  const landed = shown.some(
    ({ current, pullRequest }) =>
      current && pullRequest.state === 'Merged' && pullRequest.head === head?.head,
  )

  return landed && changes !== null ? { ...changes, ahead: 0 } : changes
}

export const badgeOf = (
  id: ThreadId,
  [primary, ...others]: ReadonlyArray<ShownPullRequest>,
): ReadonlyArray<PullRequestBadge> => {
  if (primary === undefined) {
    return []
  }

  const { pullRequest } = primary
  const { number, state, checks, stack } = pullRequest

  return [
    {
      id,
      number,
      state,
      checks,
      attention: pullRequestAttention(pullRequest),
      ...(stack && { stack: { position: stack.position, size: stack.layers.length } }),
      others: others.length,
    },
  ]
}

export const shownMerge = (
  merges: ReadonlyArray<Merge>,
  shown: ReadonlyArray<ShownPullRequest>,
): ThreadEnvironment['merge'] => {
  const found = merges.find((merge) =>
    shown.some(
      ({ pullRequest }) =>
        merge.repository === repositoryKey(pullRequest) &&
        (merge.number === pullRequest.number ||
          pullRequest.stack?.layers.some(({ number }) => number === merge.number) === true),
    ),
  )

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

  return (stack?.layers ?? []).flatMap(({ number, branch }) => {
    const found = neighbors.find((other) => currentBranch(other) === branch)

    return found === undefined ? [] : [{ number, thread: found.id }]
  })
}
