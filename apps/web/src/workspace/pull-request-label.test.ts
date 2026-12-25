import { expect, test } from 'bun:test'

import { badgeAttention, badgeDot, badgeLabel, holdText } from './pull-request-label.ts'
import { badge } from './pull-request.test-utils.ts'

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

test.each([
  [badge({ checks: 'Pending', review: 'Required', running: 2 }), undefined],
  [badge({ attention: 'Conflict', merge: 'Conflict', stale: true }), undefined],
  [badge({ attention: 'Conflict', merge: 'Conflict' }), 'Conflicts'],
  [badge({ attention: 'Checks', checks: 'Failing', failing: 2 }), '2 checks failing'],
  [badge({ attention: 'Review', review: 'ChangesRequested' }), 'Changes requested'],
  [badge({ attention: 'Review', passed: 3 }), 'Unresolved comments'],
  [badge({ attention: 'Below', blocker: 227 }), 'Blocked by #227'],
])('asks for attention only with a reason to act: %#', (input, text) => {
  expect(badgeAttention(input)?.text).toBe(text)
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
