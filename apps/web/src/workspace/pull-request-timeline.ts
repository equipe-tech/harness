import type { PullRequestDetail } from '@harness/contracts/pull-request-detail'

import { groupedActivity } from './pull-request-activity.ts'
import type { ActivityGroup } from './pull-request-activity.ts'
import { entryOpen } from './pull-request-page.ts'
import type { ActivityFilter, PullRequestPage } from './pull-request-page.ts'

export type Milestone = {
  readonly _tag: 'Opened' | 'Merged' | 'Closed'
  readonly id: string
  readonly author: string | null
  readonly at: number
}

export type TimelineEntry = ActivityGroup | Milestone

const recentCount = 8

const smallestFold = 3

const openConversation = (entry: TimelineEntry) => entry._tag === 'Conversation' && !entry.resolved

const matches: Record<ActivityFilter, (entry: TimelineEntry) => boolean> = {
  All: () => true,
  Conversation: ({ _tag }) => _tag === 'Conversation' || _tag === 'Comment' || _tag === 'Review',
  Unresolved: openConversation,
  Commits: ({ _tag }) => _tag === 'Commits',
}

const milestones = ({
  author,
  createdAt,
  ended,
  pullRequest,
}: PullRequestDetail): ReadonlyArray<Milestone> => [
  { _tag: 'Opened', id: 'opened', author, at: createdAt },
  ...(ended === null
    ? []
    : [
        {
          _tag: pullRequest.state === 'Merged' ? ('Merged' as const) : ('Closed' as const),
          id: 'ended',
          author: ended.by,
          at: ended.at,
        },
      ]),
]

const happenedAt = (entry: TimelineEntry) =>
  entry._tag === 'Commits' ? Math.max(...entry.commits.map(({ at }) => at)) : entry.at

export const entryIds = (entry: TimelineEntry) =>
  entry._tag === 'Commits' ? entry.commits.map(({ id }) => id) : [entry.id]

const held = ({ focused, reply }: PullRequestPage, entry: TimelineEntry) =>
  entryIds(entry).some((id) => id === focused || id === reply)

export const pullRequestTimeline = (detail: PullRequestDetail, page: PullRequestPage) => {
  const entries = [...milestones(detail), ...groupedActivity(detail.activity).toReversed()]
    .filter((entry) => matches[page.activity](entry) || held(page, entry))
    .toSorted((left, right) => happenedAt(left) - happenedAt(right))

  const recent = entries.length - recentCount

  const kept = entries.filter(
    (entry, index) =>
      index >= recent ||
      openConversation(entry) ||
      entryOpen(page, entryIds(entry)) ||
      held(page, entry),
  )

  const older = entries.length - kept.length

  if (older < smallestFold) {
    return { shown: entries, older: 0 }
  }

  return { shown: page.older ? entries : kept, older }
}
