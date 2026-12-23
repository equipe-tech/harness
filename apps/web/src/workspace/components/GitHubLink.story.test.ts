import { expect, test } from 'bun:test'

import type { GitHubItemStatus, GitHubPreview } from '@harness/contracts/github-links'
import { ThreadId } from '@harness/contracts/ids'
import { Story } from 'effect/ui/testing'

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

test('records the newer state that a hover reads for every link to the item', () => {
  const link = Story.start(GitHubLinkNoDeps, {
    thread: ThreadId.make('alpha'),
    text: 'the totals fix',
    source: { _tag: 'Url', url },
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
