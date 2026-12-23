import type { GitHubItemStatus, GitHubPreview, GitHubTarget } from '@harness/contracts/github-links'

import type { IconName } from '#components/Icon'

import type { Tone } from './pull-request-verdict.ts'

type Item = GitHubPreview['item']

type Pull = GitHubItemStatus['pull']

type ItemView = {
  readonly icon: IconName
  readonly tone: Tone
  readonly status: { readonly tone: Tone; readonly text: string; readonly alerts: boolean }
}

const quietly = (tone: Tone, text: string) => ({ tone, text, alerts: false })

const alerting = (tone: Tone, text: string) => ({ tone, text, alerts: true })

const openStatuses: ReadonlyArray<{
  readonly applies: (pull: NonNullable<Pull>) => boolean
  readonly status: ItemView['status']
}> = [
  { applies: ({ queued }) => queued, status: quietly('Waiting', 'In merge queue') },
  { applies: ({ conflict }) => conflict, status: alerting('Failed', 'Conflicts') },
  {
    applies: ({ checks }) => checks === 'Failing',
    status: alerting('Failed', 'Checks failing'),
  },
  {
    applies: ({ review }) => review === 'ChangesRequested',
    status: alerting('Waiting', 'Changes requested'),
  },
  {
    applies: ({ checks }) => checks === 'Pending',
    status: alerting('Running', 'Checks running'),
  },
  { applies: ({ review }) => review === 'Approved', status: quietly('Ready', 'Approved') },
]

const openStatus = (pull: Pull): ItemView['status'] =>
  (pull === null ? undefined : openStatuses.find(({ applies }) => applies(pull))?.status) ??
  quietly('Ready', 'Open')

const pullRequestView = (
  state: Extract<Item, { _tag: 'PullRequest' }>['state'],
  pull: Pull,
): ItemView => {
  switch (state) {
    case 'Merged':
      return { icon: 'pullRequestMerged', tone: 'Merged', status: quietly('Merged', 'Merged') }
    case 'Closed':
      return { icon: 'pullRequestClosed', tone: 'Failed', status: quietly('Failed', 'Closed') }
    case 'Draft':
      return { icon: 'pullRequestDraft', tone: 'Quiet', status: quietly('Quiet', 'Draft') }
    default:
      return {
        icon: 'pullRequest',
        tone: pull?.queued === true ? 'Waiting' : 'Ready',
        status: openStatus(pull),
      }
  }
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
      return pullRequestView(item.state, pull)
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
