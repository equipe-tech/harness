import { expect, test } from 'bun:test'

import type { PullRequestActivity } from '@harness/contracts/pull-request-detail'

import { emptyPullRequestPage } from './pull-request-page.ts'
import type { PullRequestPage } from './pull-request-page.ts'
import { pullRequestTimeline } from './pull-request-timeline.ts'
import { linked, pullRequestDetail } from './pull-request.test-utils.ts'

const comment = (at: number): PullRequestActivity => ({
  _tag: 'Comment',
  id: `comment-${at}`,
  author: 'ayla',
  body: 'done',
  at,
})

const conversation = (at: number, resolved: boolean): PullRequestActivity => ({
  _tag: 'Conversation',
  id: `conversation-${at}`,
  path: 'src/totals.ts',
  line: 14,
  resolved,
  outdated: false,
  comments: [{ id: `remark-${at}`, author: 'ayla', body: 'round?', at }],
  omitted: 0,
  at,
})

const detail = pullRequestDetail(linked({ state: 'Merged' }), {
  createdAt: 1,
  ended: { by: 'ayla', at: 20 },
  activity: [
    ...Array.from({ length: 9 }, (_, index) => comment(19 - index)),
    conversation(4, false),
    conversation(3, true),
    comment(2),
  ],
})

const recent = [
  'comment-13',
  'comment-14',
  'comment-15',
  'comment-16',
  'comment-17',
  'comment-18',
  'comment-19',
  'ended',
]

const ids = (page: Partial<PullRequestPage> = {}, value = detail) => {
  const { shown, older } = pullRequestTimeline(value, { ...emptyPullRequestPage, ...page })

  return [shown.map(({ id }) => id), older]
}

test('hides older activity but never an unresolved conversation', () => {
  expect(ids()).toEqual([['conversation-4', ...recent], 5])
})

test('keeps an older entry that the person opened when newer activity arrives', () => {
  expect(ids({ entries: { 'conversation-3': true } })).toEqual([
    ['conversation-3', 'conversation-4', ...recent],
    4,
  ])
})

test('starts with the opening and ends with the merge when older activity is shown', () => {
  expect(ids({ older: true })).toEqual([
    [
      'opened',
      'comment-2',
      'conversation-3',
      'conversation-4',
      'comment-11',
      'comment-12',
      ...recent,
    ],
    5,
  ])
})

test('lists only open conversations as unresolved', () => {
  expect(ids({ activity: 'Unresolved' })).toEqual([['conversation-4'], 0])
})

test('keeps the focused entry when newer activity moves it past the limit', () => {
  expect(ids({ focused: 'comment-12' })).toEqual([['conversation-4', 'comment-12', ...recent], 4])
})

test('keeps a conversation with an open reply after someone resolves it', () => {
  expect(ids({ activity: 'Unresolved', reply: 'conversation-3' })).toEqual([
    ['conversation-3', 'conversation-4'],
    0,
  ])
})

test('keeps an open run of commits when newer activity moves it past the limit', () => {
  const commits = [7, 6, 5].map((at) => ({
    _tag: 'Commit' as const,
    id: `sha-${at}`,
    author: 'ayla',
    headline: 'fix',
    at,
  }))

  const value = pullRequestDetail(linked(), {
    createdAt: 0,
    activity: [
      ...Array.from({ length: 8 }, (_, index) => comment(19 - index)),
      ...commits,
      ...[4, 3, 2, 1].map(comment),
    ],
  })

  const { shown, older } = pullRequestTimeline(value, {
    ...emptyPullRequestPage,
    entries: { 'sha-6': true },
  })

  expect(
    shown.flatMap((entry) => (entry._tag === 'Commits' ? entry.commits.map(({ id }) => id) : [])),
  ).toEqual(['sha-7', 'sha-6', 'sha-5'])

  expect([shown.length, older]).toEqual([9, 5])
})
