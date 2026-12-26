import type { GitHubItemStatus, GitHubPreview, GitHubTarget } from '@harness/contracts/github-links'
import type { FollowedPullRequest, PullRequestStatus } from '@harness/contracts/pull-request'
import { pullRequestStatus } from '@harness/contracts/pull-request-status'

import type { IconName } from '#components/Icon'

import { stateIcons, stateNames, statusLook } from './pull-request-label.ts'
import type { Tone } from './pull-request-label.ts'
import { pullRequestKey } from './pull-request-state.ts'

type Item = GitHubPreview['item']

type Pull = GitHubItemStatus['pull']

type State = FollowedPullRequest['state']

type ItemView = {
  readonly icon: IconName
  readonly tone: Tone
  readonly status: { readonly tone: Tone; readonly text: string; readonly alerts: boolean }
}

const quietly = (tone: Tone, text: string) => ({ tone, text, alerts: false })

const markTone = (state: State, queued: boolean): Tone => {
  switch (state) {
    case 'Merged':
      return 'Merged'
    case 'Closed':
      return 'Failed'
    case 'Draft':
      return 'Quiet'
    case 'Open':
      return queued ? 'Waiting' : 'Ready'
  }
}

const statusView = (state: State, status: PullRequestStatus): ItemView => {
  const { tone, text, dot } = statusLook(status)

  return {
    icon: stateIcons[state],
    tone: markTone(state, status.kind === 'Queued'),
    status: { tone, text, alerts: dot !== null },
  }
}

const unread: NonNullable<Pull> = {
  checks: 'None',
  review: 'None',
  conflict: false,
  queued: false,
  additions: 0,
  deletions: 0,
  changedFiles: 0,
}

const polledView = (state: State, pull: Pull): ItemView => {
  const { checks, review, conflict, queued } = pull ?? unread

  const status = pullRequestStatus({
    state,
    checks,
    checkRuns: [],
    review,
    unresolved: 0,
    merge: conflict ? 'Conflict' : 'Clean',
    queue: queued ? { position: null } : null,
    usesQueue: false,
    stack: null,
  })

  const view = statusView(state, status)
  const settled = review === 'Approved' ? 'Approved' : stateNames[state]

  return status.kind === 'Ready' ? { ...view, status: quietly('Ready', settled) } : view
}

const issueViews: Record<Extract<Item, { _tag: 'Issue' }>['state'], ItemView> = {
  Open: { icon: 'issueOpen', tone: 'Ready', status: quietly('Ready', 'Open') },
  Completed: { icon: 'circleCheck', tone: 'Merged', status: quietly('Merged', 'Closed') },
  NotPlanned: { icon: 'issueNotPlanned', tone: 'Quiet', status: quietly('Quiet', 'Not planned') },
}

export const itemView = (item: Item, pull: Pull): ItemView | undefined => {
  switch (item._tag) {
    case 'Commit':
      return undefined
    case 'Issue':
      return issueViews[item.state]
    case 'PullRequest':
      return polledView(item.state, pull)
  }
}

export const newestItem = (
  status: GitHubItemStatus | undefined,
  preview: GitHubPreview | undefined,
): { readonly item: Item; readonly pull: Pull } | undefined => {
  if (status === undefined) {
    return preview && { item: preview.item, pull: null }
  }

  const { item, pull, checkedAt } = status

  const moved =
    preview !== undefined &&
    preview.checkedAt > checkedAt &&
    preview.item._tag !== 'Commit' &&
    preview.item.state !== item.state

  return moved ? { item: preview.item, pull: null } : { item, pull }
}

export const followedItem = (
  followed: ReadonlyArray<FollowedPullRequest> | null,
  target: GitHubTarget | undefined,
) => {
  if (target?._tag !== 'Item') {
    return undefined
  }

  const key = pullRequestKey(target).toLowerCase()

  return followed?.find((candidate) => pullRequestKey(candidate).toLowerCase() === key)
}

export type ShownItem = {
  readonly item: Item
  readonly view: ItemView | undefined
  readonly diff: { readonly additions: number; readonly deletions: number } | undefined
}

export const shownItem = (
  followed: FollowedPullRequest | undefined,
  newest: ReturnType<typeof newestItem>,
): ShownItem | undefined => {
  if (followed !== undefined) {
    const { number, state, status, diff } = followed

    return {
      item: { _tag: 'PullRequest', number, state },
      view: statusView(state, status),
      diff,
    }
  }

  return (
    newest && {
      item: newest.item,
      view: itemView(newest.item, newest.pull),
      diff: newest.pull ?? undefined,
    }
  )
}

export const openedPreview = (
  target: GitHubTarget | undefined,
  status: GitHubItemStatus | undefined,
): GitHubPreview | undefined =>
  target?._tag === 'Item' && target.subject === undefined && status !== undefined
    ? {
        repository: `${target.owner}/${target.name}`,
        item: status.item,
        entry: {
          action: 'Opened',
          author: status.author,
          at: status.openedAt,
          text: status.title,
        },
        checkedAt: status.checkedAt,
      }
    : undefined

export const withItem = (preview: GitHubPreview, item: Item | undefined): GitHubPreview =>
  item === undefined || preview.item._tag === 'Commit' ? preview : { ...preview, item }

export const movedStatus = (
  status: GitHubItemStatus | undefined,
  preview: GitHubPreview | undefined,
): GitHubItemStatus | undefined => {
  if (status === undefined || preview === undefined) {
    return undefined
  }

  const item = newestItem(status, preview)?.item

  return item === undefined || item._tag === 'Commit' || item === status.item
    ? undefined
    : { ...status, item, pull: null, checkedAt: preview.checkedAt }
}
