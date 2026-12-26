import { expect, test } from 'bun:test'

import type { GitHubItemStatus, GitHubPreview } from '@harness/contracts/github-links'
import { ThreadId } from '@harness/contracts/ids'
import type { FollowedPullRequest } from '@harness/contracts/pull-request'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { followedRecords } from '../followed-records.ts'
import { RecordGitHubItem } from '../record-github-item.ts'
import { GitHubLinkMessage, GitHubLinkNoDeps } from './GitHubLink.ts'

const url = 'https://github.com/team/app/pull/7'

const target = { owner: 'team', name: 'app', number: 7 }

const status: GitHubItemStatus = {
  item: { _tag: 'PullRequest', number: 7, state: 'Open' },
  title: 'Fix totals',
  author: null,
  openedAt: 0,
  pull: null,
  checkedAt: 10,
}

const preview: GitHubPreview = {
  repository: 'team/app',
  item: { _tag: 'PullRequest', number: 7, state: 'Merged' },
  entry: { action: 'Opened', author: null, at: 0, text: 'Fix totals' },
  checkedAt: 20,
}

const propsWith = (followed: ReadonlyArray<FollowedPullRequest> | null) => ({
  thread: ThreadId.make('alpha'),
  text: 'the totals fix',
  source: { _tag: 'Url' as const, url },
  followed: followed && followedRecords(followed),
})

test('shows the record of a followed pull request without a separate read', () => {
  const followed: ReadonlyArray<FollowedPullRequest> = [
    {
      owner: 'Team',
      name: 'app',
      number: 7,
      title: 'Fix totals',
      state: 'Open',
      status: { kind: 'Unresolved', count: 2 },
      stale: true,
    },
  ]

  const links = HtmlScene.start(GitHubLinkNoDeps, propsWith(followed)).all(HtmlLocator.role('link'))

  const reads = (records: typeof followed | null) =>
    Story.start(GitHubLinkNoDeps, propsWith(records)).queries.status.length

  expect(links.map(({ attrs }) => attrs?.['aria-description'])).toEqual([
    '2 unresolved comments, last known state',
  ])

  expect([reads(followed), reads(null), reads([])]).toEqual([0, 0, 1])
})

test('records the newer state that a hover reads for every link to the item', () => {
  const link = Story.start(GitHubLinkNoDeps, {
    thread: ThreadId.make('alpha'),
    text: 'the totals fix',
    source: { _tag: 'Url', url },
    followed: followedRecords([]),
  })
    .loaded('status', target, status)
    .send(GitHubLinkMessage.RequestedOpenCard())
    .loaded('preview', { _tag: 'Item', ...target }, preview)

  expect(
    link.pending
      .filter(({ command }) => command.name === RecordGitHubItem.key)
      .map(({ command }) => command.args),
  ).toEqual([
    {
      target,
      status: {
        ...status,
        item: { _tag: 'PullRequest', number: 7, state: 'Merged' },
        checkedAt: 20,
      },
    },
  ])
})
