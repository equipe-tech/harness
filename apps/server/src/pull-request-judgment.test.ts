import { expect, test } from 'bun:test'

import type { PullRequest } from '@harness/contracts/pull-request'
import type { PullRequestWait } from '@harness/contracts/thread-watch'

import { judgePullRequest, knownPullRequest } from './pull-request-judgment.ts'
import type { Judgment } from './pull-request-judgment.ts'
import { checkRun, pullRequest } from './pull-request.fixture.ts'

const head = 'a'.repeat(40)
const pushed = 'b'.repeat(40)

const green = { checks: 'Passing', checkRuns: [checkRun('test', 'Passing')] } as const
const red = { checks: 'Failing', checkRuns: [checkRun('test', 'Failing')] } as const
const running = { checks: 'Pending', checkRuns: [checkRun('test', 'Pending')] } as const
const unchecked = { checks: 'None', checkRuns: [] } as const

type Read = Partial<PullRequest>

const judge = (until: PullRequestWait['until'], [first = {}, ...rest]: ReadonlyArray<Read>) => {
  const read = (changes: Read) => pullRequest(7, 'feat/wait', head, changes)
  let judgment: Judgment = { known: knownPullRequest(read(first)) }

  for (const [index, changes] of [first, ...rest].entries()) {
    const judged = judgePullRequest(until, judgment, {
      ...read(changes),
      observedAt: index * 30_000,
    })

    if (judged.found) {
      return { ...judged.found, read: index }
    }

    judgment = judged.judgment
  }

  return undefined
}

const twoRuns = {
  checks: 'Passing',
  checkRuns: [checkRun('lint', 'Passing'), checkRun('test', 'Passing')],
} as const

test.each<[string, ReadonlyArray<Read>, object | undefined]>([
  ['passes after two reads of one head', [green, green], { end: 'checksPassed', read: 1 }],
  [
    'reports failures only when every check finished',
    [
      { checks: 'Failing', checkRuns: [checkRun('lint', 'Failing'), checkRun('test', 'Pending')] },
      red,
      red,
    ],
    { end: 'checksFailed', status: 'ChecksFailing', read: 2 },
  ],
  [
    'starts again on a new head',
    [green, { ...green, head: pushed }, { ...green, head: pushed }],
    { end: 'checksPassed', read: 2 },
  ],
  [
    'starts again when another check appears',
    [green, twoRuns, twoRuns],
    { end: 'checksPassed', read: 2 },
  ],
  [
    'starts again when another job replaces one',
    [
      { ...green, checkRuns: [{ ...checkRun('test', 'Passing'), id: 'one' }] },
      { ...green, checkRuns: [{ ...checkRun('test', 'Passing'), id: 'two' }] },
      { ...green, checkRuns: [{ ...checkRun('test', 'Passing'), id: 'two' }] },
    ],
    { end: 'checksPassed', read: 2 },
  ],
  [
    'does not take an incomplete list for a conflict that keeps checks from starting',
    [
      { ...green, checks: 'None', checksIncomplete: true, merge: 'Conflict' },
      { ...green, checks: 'None', checksIncomplete: true, merge: 'Conflict' },
    ],
    undefined,
  ],
  ['never passes a head without checks', [unchecked, unchecked, unchecked], undefined],
  [
    'never passes without the runs behind the state',
    [
      { checks: 'Passing', checkRuns: [] },
      { checks: 'Passing', checkRuns: [] },
    ],
    undefined,
  ],
  [
    'waits while a failed rollup has checks that were not read',
    [
      { ...red, checksIncomplete: true },
      { ...red, checksIncomplete: true },
    ],
    undefined,
  ],
  [
    'ends for a conflict that keeps checks from starting',
    [
      { ...unchecked, merge: 'Conflict' },
      { ...unchecked, merge: 'Conflict' },
    ],
    { end: 'blocked', status: 'Conflict', read: 1 },
  ],
  [
    'ends at once when it closes',
    [running, { ...running, state: 'Closed' }],
    { end: 'closed', read: 1 },
  ],
])('checks: %s', (_, reads, expected) => {
  expect(judge('checks', reads)).toEqual(expected && expect.objectContaining(expected))
})

const queued = { ...green, usesQueue: true, queue: { position: 1 } } as const
const requested = { ...green, review: 'ChangesRequested' } as const

test.each<[string, ReadonlyArray<Read>, object | undefined]>([
  [
    'waits for a required review',
    [
      { ...green, review: 'Required', merge: 'Blocked' },
      { ...green, review: 'Required', merge: 'Blocked' },
    ],
    undefined,
  ],
  [
    'ends for a new failure while other checks run',
    [
      running,
      { checks: 'Failing', checkRuns: [checkRun('lint', 'Failing'), checkRun('test', 'Pending')] },
      { checks: 'Failing', checkRuns: [checkRun('lint', 'Failing'), checkRun('test', 'Pending')] },
    ],
    { end: 'blocked', status: 'ChecksFailing', read: 2 },
  ],
  ['keeps waiting for a blocker that start reported', [requested, requested, requested], undefined],
  [
    'ends for requested changes that come back',
    [requested, green, requested, requested],
    {
      end: 'blocked',
      status: 'ChangesRequested',
      read: 3,
    },
  ],
  [
    'ends for new comments behind a known request',
    [
      { ...requested, unresolved: 1 },
      { ...requested, unresolved: 2 },
      { ...requested, unresolved: 2 },
    ],
    { end: 'blocked', status: 'Unresolved', read: 2 },
  ],
  [
    'ends for failed checks of a new head',
    [red, { ...red, head: pushed }, { ...red, head: pushed }],
    { end: 'blocked', status: 'ChecksFailing', read: 2 },
  ],
  [
    'ignores blockers while the queue holds it',
    [queued, { ...queued, ...red }, { ...queued, ...red }],
    undefined,
  ],
  [
    'confirms each blocker on its own',
    [
      green,
      { ...green, merge: 'Conflict' },
      { ...green, state: 'Draft' },
      { ...green, state: 'Draft' },
    ],
    { end: 'blocked', status: 'Draft', read: 3 },
  ],
  [
    'ends after it left the queue',
    [
      { ...queued, dequeuedAt: 5 },
      { ...green, dequeuedAt: 9 },
      { ...green, dequeuedAt: 9 },
    ],
    { end: 'leftQueue', read: 2 },
  ],
  [
    'does not take the removal of a merge for a failure',
    [queued, { ...green, dequeuedAt: 9 }, { ...green, dequeuedAt: 9, state: 'Merged' }],
    { end: 'merged', read: 2 },
  ],
  [
    'ignores a removal before the watch',
    [
      { ...green, dequeuedAt: 5 },
      { ...green, dequeuedAt: 5 },
    ],
    undefined,
  ],
])('merged: %s', (_, reads, expected) => {
  expect(judge('merged', reads)).toEqual(expected && expect.objectContaining(expected))
})

test('confirms a result 20 seconds after its first read and not earlier', () => {
  const first = pullRequest(7, 'feat/wait', head, { ...green, observedAt: 1000 })
  const { judgment } = judgePullRequest('checks', { known: knownPullRequest(first) }, first)

  const later = (observedAt: number) =>
    judgePullRequest('checks', judgment, { ...first, observedAt }).found

  expect(later(20_999)).toBeUndefined()
  expect(later(21_000)).toEqual({ end: 'checksPassed', status: 'Ready' })
})
