import { expect, test } from 'bun:test'

import type { PullRequestActivity } from '@harness/contracts/pull-request-detail'

import { groupedActivity } from './pull-request-activity.ts'

test('keeps the previews of an activity payload while only the clock changes', () => {
  const activity: ReadonlyArray<PullRequestActivity> = [
    { _tag: 'Comment', id: '1', author: 'ayla', body: 'Remark', at: 0 },
  ]

  expect(groupedActivity(activity)).toBe(groupedActivity(activity))
})
