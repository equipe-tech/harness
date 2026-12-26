import type { ThreadId } from '@harness/contracts/ids'
import { activePullRequest, PullRequestLayer } from '@harness/contracts/pull-request'
import type {
  FollowedPullRequest,
  LinkedPullRequest,
  PullRequest,
  PullRequestBadge,
  PullRequestStack,
  PullRequestTarget,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import { pullRequestStatus, stackLayerStatus } from '@harness/contracts/pull-request-status'
import { Struct } from 'effect'

import type { CheckoutRead } from './checkout-changes.ts'
import { repositoryKey } from './checkout-refs.ts'
import type { Merge } from './pull-request-reads.ts'
import { pullRequestKey } from './pull-request-store.ts'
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

export const pushesTo = (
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

const layerFields = Struct.keys(PullRequestLayer.fields)

const currentStack = (
  { owner, name, number: own }: PullRequest,
  { layers: [first, ...rest], ...stack }: PullRequestStack,
  saved: SavedPullRequests,
): PullRequestStack => {
  const currentLayer = (layer: PullRequestLayer) => {
    const known =
      layer.number === own ? undefined : saved.observation({ owner, name, number: layer.number })

    return known === undefined ? layer : Struct.pick(known, layerFields)
  }

  return { ...stack, layers: [currentLayer(first), ...rest.map(currentLayer)] }
}

export const currentPullRequest = (target: PullRequestTarget, saved: SavedPullRequests) => {
  const pullRequest = saved.observation(target)

  return pullRequest?.stack
    ? { ...pullRequest, stack: currentStack(pullRequest, pullRequest.stack, saved) }
    : pullRequest
}

export const stateWithin = (holder: PullRequest, number: number) =>
  holder.number === number
    ? holder.state
    : holder.stack?.layers.find((layer) => layer.number === number)?.state

export const shownPullRequests = (
  checkout: ThreadCheckout,
  saved: SavedPullRequests,
): ReadonlyArray<ShownPullRequest> =>
  [...saved.links(checkout.id).values()]
    .flatMap((link) => {
      const pullRequest = currentPullRequest(link, saved)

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

  const { commit, diffRevision: _, ...changes } = read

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
  const { number, state, stack } = pullRequest

  return [
    {
      id,
      number,
      state,
      status: pullRequestStatus(pullRequest),
      stale,
      ...(stack && { stack: { position: stack.position, size: stack.layers.length } }),
      others: others.length,
    },
  ]
}

export const followedPullRequest = (
  pullRequest: PullRequest,
  stale: boolean,
): FollowedPullRequest => ({
  ...Struct.pick(pullRequest, ['owner', 'name', 'number', 'title', 'state']),
  status: pullRequestStatus(pullRequest),
  stale,
  diff: Struct.pick(pullRequest, ['additions', 'deletions']),
})

const followedLayers = (
  pullRequest: PullRequest,
  stale: boolean,
): ReadonlyArray<FollowedPullRequest> =>
  (pullRequest.stack?.layers ?? []).map((layer) => ({
    owner: pullRequest.owner,
    name: pullRequest.name,
    ...Struct.pick(layer, ['number', 'title', 'state']),
    status: stackLayerStatus(pullRequest, layer),
    stale,
  }))

export const followedPullRequests = (
  checkouts: ReadonlyArray<ThreadCheckout>,
  awaited: ReadonlyArray<PullRequestTarget>,
  saved: SavedPullRequests,
  isStale: (pullRequest: PullRequest) => boolean,
): ReadonlyArray<FollowedPullRequest> => {
  const linked = checkouts
    .filter(({ coordinator, archivedAt }) => coordinator === null && archivedAt === null)
    .flatMap(({ id }) => [...saved.links(id).values()])
    .filter(({ dismissed }) => dismissed === 0)

  const pullRequests = [...linked, ...awaited]
    .flatMap((target) => currentPullRequest(target, saved) ?? [])
    .toSorted((left, right) => left.observedAt - right.observedAt)

  const records = [
    ...pullRequests.flatMap((entry) => followedLayers(entry, isStale(entry))),
    ...pullRequests.map((entry) => followedPullRequest(entry, isStale(entry))),
  ].map((record) => [pullRequestKey(record), record] as const)

  return [...new Map(records)]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([, record]) => record)
}

export const reachablePullRequest = (
  shown: ReadonlyArray<ShownPullRequest>,
  target: PullRequestTarget,
) => mergeConcerns({ repository: repositoryKey(target), number: target.number }, shown)

export const mergeConcerns = (
  { repository, number }: Pick<Merge, 'repository' | 'number'>,
  shown: ReadonlyArray<ShownPullRequest>,
) =>
  shown.some(
    ({ pullRequest }) =>
      repositoryKey(pullRequest) === repository &&
      (pullRequest.number === number ||
        pullRequest.stack?.layers.some((layer) => layer.number === number) === true),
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
