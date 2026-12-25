import type { PullRequestActivity } from '@harness/contracts/pull-request-detail'
import { Function } from 'effect'

import { githubMarkdown, githubPreview } from './github-markdown.ts'

type Commit = Extract<PullRequestActivity, { _tag: 'Commit' }>

type Remark = Exclude<PullRequestActivity, Commit>

export type ActivityGroup =
  | (Remark & { readonly preview: string; readonly blank: boolean })
  | { readonly _tag: 'Commits'; readonly id: string; readonly commits: ReadonlyArray<Commit> }

const described = (entry: Remark): ActivityGroup => {
  const body = entry._tag === 'Conversation' ? entry.comments[0].body : entry.body

  return { ...entry, preview: githubPreview(body), blank: githubMarkdown(body).length === 0 }
}

export const groupedActivity = Function.memoize(
  (activity: ReadonlyArray<PullRequestActivity>): ReadonlyArray<ActivityGroup> => {
    const groups: Array<ActivityGroup> = []

    for (const entry of activity) {
      if (entry._tag !== 'Commit') {
        groups.push(described(entry))

        continue
      }

      const last = groups.at(-1)
      const earlier = last?._tag === 'Commits' ? groups.splice(-1, 1) && last.commits : []

      groups.push({ _tag: 'Commits', id: '', commits: [...earlier, entry] })
    }

    return groups.map((group, index) =>
      group._tag === 'Commits'
        ? { ...group, id: `commits:${groups[index + 1]?.id ?? 'first'}` }
        : group,
    )
  },
)
