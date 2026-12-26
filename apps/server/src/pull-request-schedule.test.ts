import { expect, test } from 'bun:test'

import { backedOff, readBlocked, readDue, settled } from './pull-request-schedule.ts'
import type { Backoff, ReadFacts, ReadRequest } from './pull-request-schedule.ts'

const minute = 60_000
const now = 100 * minute

const idle: ReadFacts = { watched: false, urgent: false, activeAt: 0, ended: false }

const dueAfter = (
  facts: Partial<ReadFacts>,
  elapsed: number,
  {
    connected = true,
    request,
    mergeTime = false,
  }: { connected?: boolean; request?: ReadRequest; mergeTime?: boolean } = {},
) => readDue({ ...idle, ...facts }, { readAt: now - elapsed, request, mergeTime }, connected, now)

test.each([
  ['a watched thread', { watched: true }, 30_000],
  ['pending checks or a running merge', { urgent: true }, 30_000],
  ['recent activity', { activeAt: now - 29 * minute }, 2 * minute],
  ['an idle thread', { activeAt: now - 30 * minute }, 10 * minute],
])('reads %s on its own interval', (_, facts, every) => {
  expect([dueAfter(facts, every - 1), dueAfter(facts, every)]).toEqual([false, true])
})

test('reads at most every ten minutes without a client and never polls ended pull requests', () => {
  const offline = { connected: false }

  expect([
    dueAfter({ urgent: true }, 10 * minute - 1, offline),
    dueAfter({ urgent: true }, 10 * minute, offline),
    dueAfter({}, 1, { connected: false, request: 'Auto' }),
    dueAfter({ ended: true, watched: true }, 60 * minute),
    dueAfter({ ended: true }, 1, { request: 'Manual' }),
  ]).toEqual([false, true, false, false, true])
})

test('reads for the watch of an agent every 30 seconds and after a command without a client', () => {
  const offline = { connected: false }

  expect([
    dueAfter({ awaited: true }, 30_000 - 1, offline),
    dueAfter({ awaited: true, ended: true }, 30_000, offline),
    dueAfter({ awaited: true }, 1, { connected: false, request: 'Auto' }),
  ]).toEqual([false, true, true])
})

test('retries a missing merge time every ten minutes without a client and never delays another request', () => {
  const ended = { ended: true }

  expect([
    dueAfter(ended, 10 * minute - 1, { connected: false, mergeTime: true }),
    dueAfter(ended, 10 * minute, { connected: false, mergeTime: true }),
    dueAfter(ended, 1, { request: 'Auto', mergeTime: true }),
  ]).toEqual([false, true, true])
})

test('backs off from one to fifteen minutes and lets a person retry all but a known rate limit', () => {
  const offline = { reason: 'Offline', until: null } as const

  const waits = Array.from({ length: 6 }, (_, failures) =>
    backedOff({ ...settled, failures }, offline, now),
  ).map(({ retryAt }) => (retryAt - now) / minute)

  const failed: Backoff = backedOff(settled, offline, now)
  const limited = backedOff(settled, { reason: 'RateLimited', until: now + 40 * minute }, now)

  expect(waits).toEqual([1, 2, 4, 8, 15, 15])

  expect([
    readBlocked(failed, false, now),
    readBlocked(failed, true, now),
    readBlocked(limited, true, now + 39 * minute),
    readBlocked(limited, false, now + 40 * minute),
  ]).toEqual([true, false, true, false])
})
