import type { PullRequestActivity, PullRequestDetail } from '@harness/contracts/pull-request-detail'
import { Schema } from 'effect'

export const ActivityFilter = Schema.Literals(['All', 'Conversation', 'Unresolved', 'Commits'])

export type ActivityFilter = typeof ActivityFilter.Type

type Milestone = {
  readonly _tag: 'Opened' | 'Merged' | 'Closed'
  readonly id: string
  readonly author: string | null
  readonly at: number
}

export type TimelineEntry = PullRequestActivity | Milestone

const recentCount = 8

const smallestFold = 3

const openConversation = (entry: TimelineEntry) => entry._tag === 'Conversation' && !entry.resolved

const matches: Record<ActivityFilter, (entry: TimelineEntry) => boolean> = {
  All: () => true,
  Conversation: ({ _tag }) => _tag === 'Conversation' || _tag === 'Comment' || _tag === 'Review',
  Unresolved: openConversation,
  Commits: ({ _tag }) => _tag === 'Commit',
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

export const pullRequestTimeline = (
  detail: PullRequestDetail,
  { filter, older }: { readonly filter: ActivityFilter; readonly older: boolean },
) => {
  const entries = [...milestones(detail), ...detail.activity]
    .filter(matches[filter])
    .toSorted((left, right) => left.at - right.at)

  const recent = entries.length - recentCount
  const shown = entries.filter((entry, index) => index >= recent || openConversation(entry))
  const hidden = entries.length - shown.length

  return older || hidden < smallestFold ? { shown: entries, hidden: 0 } : { shown, hidden }
}
