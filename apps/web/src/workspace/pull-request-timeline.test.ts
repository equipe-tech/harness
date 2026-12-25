import { expect, test } from 'bun:test'

import type { PullRequestActivity } from '@harness/contracts/pull-request-detail'

import { pullRequestTimeline } from './pull-request-timeline.ts'
import { linked, pullRequestDetail } from './pull-request.test-utils.ts'

const commit = (at: number): PullRequestActivity => ({
  _tag: 'Commit',
  id: `commit-${at}`,
  author: 'ayla',
  headline: 'fix',
  at,
})

const conversation = (at: number, resolved: boolean): PullRequestActivity => ({
  _tag: 'Conversation',
  id: `conversation-${at}`,
  path: 'src/totals.ts',
  line: 14,
  resolved,
  outdated: false,
  comments: [{ id: `comment-${at}`, author: 'ayla', body: 'round?', at }],
  omitted: 0,
  at,
})

const detail = pullRequestDetail(linked({ state: 'Merged' }), {
  createdAt: 1,
  ended: { by: 'ayla', at: 20 },
  activity: [
    ...Array.from({ length: 9 }, (_, index) => commit(19 - index)),
    conversation(4, false),
    conversation(3, true),
    commit(2),
  ],
})

const ids = (options: Parameters<typeof pullRequestTimeline>[1]) => {
  const { shown, hidden } = pullRequestTimeline(detail, options)

  return [shown.map(({ id }) => id), hidden]
}

test('hides older activity but never an unresolved conversation', () => {
  expect(ids({ filter: 'All', older: false })).toEqual([
    [
      'conversation-4',
      'commit-13',
      'commit-14',
      'commit-15',
      'commit-16',
      'commit-17',
      'commit-18',
      'commit-19',
      'ended',
    ],
    5,
  ])
})

test('starts with the opening and ends with the merge when older activity is shown', () => {
  expect(ids({ filter: 'All', older: true })).toEqual([
    [
      'opened',
      'commit-2',
      'conversation-3',
      'conversation-4',
      ...Array.from({ length: 9 }, (_, index) => `commit-${index + 11}`),
      'ended',
    ],
    0,
  ])
})

test('lists only open conversations as unresolved', () => {
  expect(ids({ filter: 'Unresolved', older: false })).toEqual([['conversation-4'], 0])
})
