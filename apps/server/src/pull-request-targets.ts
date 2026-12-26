import type { GitHubRemote } from '@harness/contracts/github-links'
import { activePullRequest } from '@harness/contracts/pull-request'
import type { PullRequest, PullRequestTarget } from '@harness/contracts/pull-request'

import { repositoryKey } from './checkout-refs.ts'
import type { Awaited } from './pull-request-audience.ts'
import type { Repository } from './pull-request-repositories.ts'
import type { ReadFacts } from './pull-request-schedule.ts'
import { pullRequestKey } from './pull-request-store.ts'
import type { RemoteCommand } from './remote-commands.ts'
import type { ThreadCheckout } from './thread-checkouts.ts'
import type { SavedPullRequests } from './thread-pull-requests.ts'

export type ReadTarget = {
  readonly key: string
  readonly repository: GitHubRemote
  readonly branch?: string
  readonly number?: number
  readonly facts: ReadFacts
}

export const branchKey = (repository: string, branch: string) => `${repository}|${branch}`

const unknown = { watched: false, urgent: false, activeAt: 0, ended: true }

export const combinedTarget = (
  target: ReadTarget,
  other: ReadTarget | undefined,
  { watched, urgent }: Pick<ReadFacts, 'watched' | 'urgent'>,
): ReadTarget => {
  const { facts } = target
  const known = other?.facts ?? unknown

  return {
    ...target,
    facts: {
      watched: watched || known.watched,
      urgent: urgent || facts.urgent || known.urgent,
      activeAt: Math.max(facts.activeAt ?? 0, known.activeAt ?? 0),
      ended: facts.ended && known.ended,
    },
  }
}

export const awaitedTarget = (target: PullRequestTarget): ReadTarget => ({
  key: pullRequestKey(target),
  repository: { owner: target.owner, name: target.name },
  number: target.number,
  facts: { ...unknown, awaited: true },
})

export const tracksBranch = (checkout: ThreadCheckout, state: Repository, branch: string) => {
  const { archivedAt, coordinator, head } = checkout

  return (
    archivedAt === null &&
    coordinator === null &&
    head?.headBranch === branch &&
    !head.onDefault &&
    head.repository !== null &&
    repositoryKey(head.repository) === state.key
  )
}

export const withSoon = (
  targets: ReadonlyArray<ReadTarget>,
  due: ReadonlySet<ReadTarget>,
  soon: (target: ReadTarget) => boolean,
) => {
  const ordinary = [...due].some(({ facts }) => !facts.awaited)

  return targets.filter(
    (target) => due.has(target) || ((ordinary || target.facts.awaited) && soon(target)),
  )
}

const checking = (pullRequest: PullRequest) =>
  pullRequest.checks === 'Pending' ||
  (pullRequest.stack?.layers.some(
    (layer) => activePullRequest(layer) && layer.checks === 'Pending',
  ) ??
    false)

const factsOf = (
  checkout: ThreadCheckout,
  pullRequests: ReadonlyArray<PullRequest>,
  ended: boolean,
): ReadFacts => ({
  watched: false,
  urgent: pullRequests.some(checking),
  activeAt: Math.max(checkout.activeAt ?? 0, ...pullRequests.map(({ updatedAt }) => updatedAt)),
  ended,
})

export const readTargets = (
  checkout: ThreadCheckout,
  saved: SavedPullRequests,
): ReadonlyArray<ReadTarget> => {
  if (checkout.archivedAt !== null || checkout.coordinator !== null) {
    return []
  }

  const links = [...saved.links(checkout.id).values()].flatMap((link) =>
    link.dismissed === 0 ? [{ link, pullRequest: saved.observation(link) }] : [],
  )

  const numbered = links.map(({ link: { owner, name, number }, pullRequest }) => ({
    key: pullRequestKey({ owner, name, number }),
    repository: { owner, name },
    number,
    facts: factsOf(
      checkout,
      pullRequest === undefined ? [] : [pullRequest],
      pullRequest !== undefined && !activePullRequest(pullRequest),
    ),
  }))

  const { head } = checkout

  if (head === null || head.repository === null || head.onDefault) {
    return numbered
  }

  const onBranch = links.flatMap(({ link, pullRequest }) =>
    link.branch === head.headBranch || pullRequest?.branch === head.headBranch ? [pullRequest] : [],
  )

  if (!head.published && onBranch.length === 0) {
    return numbered
  }

  const known = onBranch.filter((pullRequest) => pullRequest !== undefined)

  const ended =
    !known.some(activePullRequest) && known.some((pullRequest) => pullRequest.head === head.head)

  return [
    ...numbered,
    {
      key: branchKey(repositoryKey(head.repository), head.headBranch),
      repository: head.repository,
      branch: head.headBranch,
      facts: factsOf(checkout, known, ended),
    },
  ]
}

export const commandKeys = (
  checkout: ThreadCheckout,
  saved: SavedPullRequests,
  awaited: ReadonlyArray<Awaited>,
  reach: RemoteCommand['reach'],
) => {
  const { id, head } = checkout
  const repository = head?.repository && repositoryKey(head.repository)

  return [
    ...readTargets(checkout, saved).flatMap(({ key, facts }) =>
      reach === 'OpenInProject' && facts.ended ? [] : [key],
    ),
    ...awaited.flatMap((target) =>
      target.thread === id || repositoryKey(target) === repository ? [pullRequestKey(target)] : [],
    ),
  ]
}
