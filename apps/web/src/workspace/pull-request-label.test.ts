import { expect, test } from 'bun:test'

import type { PullRequest } from '@harness/contracts/pull-request'
import { pullRequestStatus } from '@harness/contracts/pull-request-status'

import { shownItem } from './github-item-view.ts'
import { badgeLabel, holdText, statusLook } from './pull-request-label.ts'
import { listedStatus } from './pull-request-stack-view.ts'
import { pullRequestVerdict } from './pull-request-verdict.ts'
import { badge, layer, linked } from './pull-request.test-utils.ts'

const run = (
  name: string,
  state: PullRequest['checkRuns'][number]['state'],
  reason?: PullRequest['checkRuns'][number]['reason'],
) => ({ name, state, url: null, ...(reason && { reason }) })

const below = (change: Parameters<typeof layer>[1]): PullRequest['stack'] => ({
  source: 'Native',
  base: 'main',
  position: 2,
  layers: [layer(235, change), layer(236)],
})

const urgent: Partial<PullRequest> = {
  merge: 'Conflict',
  checks: 'Failing',
  checkRuns: [run('a', 'Failing'), run('b', 'Failing')],
  review: 'ChangesRequested',
  unresolved: 2,
  state: 'Draft',
}

const cases: ReadonlyArray<readonly [Partial<PullRequest>, ReturnType<typeof statusLook>]> = [
  [urgent, { text: 'Conflicts', tone: 'Failed', dot: 'Attention' }],
  [
    { ...urgent, merge: 'Clean' },
    { text: '2 checks failing', tone: 'Failed', dot: 'Attention' },
  ],
  [
    { ...urgent, merge: 'Clean', checks: 'Passing' },
    { text: 'Changes requested', tone: 'Waiting', dot: 'Attention' },
  ],
  [
    { state: 'Draft', unresolved: 2, checks: 'Pending' },
    { text: '2 unresolved comments', tone: 'Waiting', dot: 'Attention' },
  ],
  [
    { state: 'Draft', checks: 'Pending' },
    { text: 'Draft', tone: 'Quiet', dot: null },
  ],
  [
    { checks: 'Failing', checkRuns: [run('a', 'Failing', 'ActionRequired')] },
    { text: '1 check awaiting approval', tone: 'Waiting', dot: 'Attention' },
  ],
  [
    {
      checks: 'Failing',
      checkRuns: [run('a', 'Failing', 'Cancelled'), run('b', 'Failing', 'Cancelled')],
    },
    { text: '2 checks cancelled', tone: 'Failed', dot: 'Attention' },
  ],
  [
    { checks: 'Pending', stack: below({ checks: 'Failing' }) },
    { text: 'Blocked by #235', tone: 'Waiting', dot: 'Attention' },
  ],
  [
    { checks: 'Pending', queue: { position: 1 }, usesQueue: true },
    { text: 'In the merge queue', tone: 'Waiting', dot: null },
  ],
  [
    { checks: 'Pending', merge: 'Behind' },
    { text: 'Behind base', tone: 'Waiting', dot: null },
  ],
  [
    { stack: below({ checks: 'Pending' }) },
    { text: 'Checks running', tone: 'Running', dot: 'Progress' },
  ],
  [
    { review: 'Required', merge: 'Blocked' },
    { text: 'Review required', tone: 'Waiting', dot: null },
  ],
  [{}, { text: 'Ready', tone: 'Ready', dot: null }],
  [
    { ...urgent, state: 'Merged' },
    { text: 'Merged', tone: 'Merged', dot: null },
  ],
]

test.each(cases)('names what holds a pull request first: %#', (change, look) => {
  expect(statusLook(pullRequestStatus(linked(change).pullRequest))).toEqual(look)
})

test.each(cases)('shows the same status in the list, a link and the page: %#', (change, look) => {
  const subject = linked(change)
  const { pullRequest } = subject
  const { owner, name, number, title, state } = pullRequest
  const status = pullRequestStatus(pullRequest)

  const link = shownItem({ owner, name, number, title, state, status, stale: false }, undefined)
    ?.view?.status

  const page = pullRequestVerdict({
    linked: subject,
    owned: true,
    detail: null,
    hold: null,
    repository: null,
    merging: false,
    now: 0,
    time: String,
  })

  expect(listedStatus(subject, pullRequest, pullRequest)).toMatchObject({
    text: look.text,
    tone: look.tone,
  })

  expect(link).toEqual({ text: look.text, tone: look.tone, alerts: look.dot !== null })

  expect(page.tone).toBe(look.tone)
})

test.each([
  [badge(), 'PR #236, open, ready'],
  [
    badge({
      status: { kind: 'BlockedBelow', blocker: 227 },
      stack: { position: 3, size: 3 },
    }),
    'PR #236, open, 3 of 3 in stack, blocked by #227',
  ],
  [
    badge({ status: { kind: 'ChecksRunning' }, stale: true, others: 2 }),
    'PR #236, open, checks running, last known state, 2 more linked',
  ],
  [badge({ state: 'Merged', status: { kind: 'Merged' } }), 'PR #236, merged'],
])('says the badge in words: %#', (input, label) => {
  expect(badgeLabel(input)).toBe(label)
})

const time = (at: number) =>
  new Intl.DateTimeFormat('en-GB', { timeStyle: 'short', timeZone: 'UTC' }).format(at)

test('says why GitHub is not read and since when', () => {
  const at = Date.UTC(2026, 11, 22, 14, 2)

  expect(holdText({ reason: 'RateLimited', until: at }, undefined, time)).toBe(
    'Rate limited until 14:02.',
  )

  expect(holdText({ reason: 'RateLimited', until: at, reserved: true }, undefined, time)).toContain(
    'Automatic updates are paused until',
  )

  expect(holdText({ reason: 'Offline', until: null }, at, time)).toBe(
    'GitHub is unreachable. Showing the last state from 14:02.',
  )
})
