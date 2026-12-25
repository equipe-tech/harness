import { expect, test } from 'bun:test'

import type { PullRequestActivity } from '@harness/contracts/pull-request-detail'

import { groupedActivity } from './pull-request-activity.ts'

test('keeps the previews of an activity payload while only the clock changes', () => {
  const activity = Array.from({ length: 9 }, (_, index): PullRequestActivity => ({
    _tag: 'Comment',
    id: String(index),
    author: 'ayla',
    body: `Remark ${index} ${'word '.repeat(10_000)}`,
    at: index,
  }))

  expect(groupedActivity(activity)).toBe(groupedActivity(activity))
})
