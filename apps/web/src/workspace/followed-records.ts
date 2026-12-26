import type { GitHubTarget } from '@harness/contracts/github-links'
import type { FollowedPullRequest, PullRequestTarget } from '@harness/contracts/pull-request'

type FollowedIndex = {
  readonly byKey: Readonly<Record<string, FollowedPullRequest>>
}

const recordKey = ({ owner, name, number }: PullRequestTarget) =>
  `${owner}/${name}#${number}`.toLowerCase()

export const followedRecords = (records: ReadonlyArray<FollowedPullRequest>): FollowedIndex => ({
  byKey: Object.fromEntries(records.map((record) => [recordKey(record), record])),
})

export const followedItem = (
  followed: FollowedIndex | null,
  target: GitHubTarget | undefined,
): FollowedPullRequest | undefined =>
  target?._tag === 'Item' ? followed?.byKey[recordKey(target)] : undefined
