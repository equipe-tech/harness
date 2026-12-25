import type { PullRequestActivity } from '@harness/contracts/pull-request-detail'

type Commit = Extract<PullRequestActivity, { _tag: 'Commit' }>

export type ActivityGroup =
  | Exclude<PullRequestActivity, { _tag: 'Commit' }>
  | { readonly _tag: 'Commits'; readonly id: string; readonly commits: ReadonlyArray<Commit> }

export const groupedActivity = (activity: ReadonlyArray<PullRequestActivity>) => {
  const groups: Array<ActivityGroup> = []

  for (const entry of activity) {
    if (entry._tag !== 'Commit') {
      groups.push(entry)

      continue
    }

    const last = groups.at(-1)
    const earlier = last?._tag === 'Commits' ? groups.splice(-1, 1) && last.commits : []

    groups.push({ _tag: 'Commits', id: `commits:${entry.id}`, commits: [...earlier, entry] })
  }

  return groups
}
