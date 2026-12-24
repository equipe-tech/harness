import { expect, test } from 'bun:test'

import type { GitHubItemStatus, GitHubPreview } from '@harness/contracts/github-links'

import { itemView, newestItem } from './github-item-view.ts'

const pull = {
  checks: 'Failing' as const,
  review: 'ChangesRequested' as const,
  conflict: false,
  queued: false,
  additions: 1,
  deletions: 1,
  changedFiles: 1,
}

const item = { _tag: 'PullRequest' as const, number: 7, state: 'Open' as const }

test('names the most urgent problem of an open pull request and none of a merged one', () => {
  expect(itemView(item, pull)?.status).toEqual({
    tone: 'Failed',
    text: 'Checks failing',
    alerts: true,
  })

  expect(itemView({ ...item, state: 'Merged' }, pull)?.status).toEqual({
    tone: 'Merged',
    text: 'Merged',
    alerts: false,
  })
})

test('follows a later preview only when it reports another state', () => {
  const status: GitHubItemStatus = {
    item,
    title: 'Fix totals',
    author: null,
    openedAt: 0,
    pull,
    checkedAt: 10,
  }

  const preview = (state: 'Open' | 'Merged', checkedAt: number): GitHubPreview => ({
    repository: 'team/app',
    item: { ...item, state },
    entry: { action: 'Opened', author: null, at: 0, text: 'Fix totals' },
    checkedAt,
  })

  expect(newestItem(status, preview('Merged', 20))).toEqual({
    item: { ...item, state: 'Merged' },
    pull: null,
  })

  expect(newestItem(status, preview('Open', 20))).toEqual({ item, pull })

  expect(newestItem(status, preview('Merged', 5))).toEqual({ item, pull })
})
