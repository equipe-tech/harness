import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { PullRequestBadge } from '@harness/contracts/pull-request'

import { badgeDot, badgeLabel, holdText } from './pull-request-label.ts'

const badge = (change: Partial<PullRequestBadge> = {}): PullRequestBadge => ({
  id: ThreadId.make('alpha'),
  number: 236,
  state: 'Open',
  checks: 'Passing',
  attention: null,
  review: 'None',
  merge: 'Clean',
  failing: 0,
  running: 0,
  passed: 0,
  blocker: null,
  stale: false,
  others: 0,
  ...change,
})

test.each([
  [badge(), 'PR #236, open', null],
  [
    badge({ attention: 'Below', stack: { position: 3, size: 3 } }),
    'PR #236, open, 3 of 3 in stack, blocked by a layer below',
    'Below',
  ],
  [
    badge({ checks: 'Pending', others: 2 }),
    'PR #236, open, checks running, 2 more linked',
    'Pending',
  ],
  [badge({ state: 'Merged', checks: 'Pending' }), 'PR #236, merged', null],
  [badge({ state: 'Draft', attention: 'Conflict' }), 'PR #236, draft, has conflicts', 'Conflict'],
])('says the badge in words: %#', (input, label, dot) => {
  expect(badgeLabel(input)).toBe(label)
  expect(badgeDot(input)).toBe(dot)
})

const time = (at: number) =>
  new Intl.DateTimeFormat('en-GB', { timeStyle: 'short', timeZone: 'UTC' }).format(at)

test('says why GitHub is not read and since when', () => {
  const at = Date.UTC(2026, 11, 22, 14, 2)

  expect(holdText({ reason: 'RateLimited', until: at }, undefined, time)).toBe(
    'Rate limited until 14:02.',
  )

  expect(holdText({ reason: 'Offline', until: null }, at, time)).toBe(
    'GitHub is unreachable. Showing the last state from 14:02.',
  )
})
