import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { TeamLimitPause } from '@harness/contracts/team-limit'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { threadSummary } from '../app-scene.test-utils.ts'
import { defaultPreferences } from './preferences.ts'
import { observedThreads, threadAlerts, threadStatuses } from './thread-alerts.ts'
import type { ThreadStatuses } from './thread-alerts.ts'

const thread = (id: string, changes: Partial<ThreadSummary>) =>
  threadSummary({ id: ThreadId.make(id), status: 'Running', lastActivityAt: 2000, ...changes })

const sound = { ...defaultPreferences, completionSound: 'Chime' as const }

const seen = (status: ThreadSummary['status'], activity = 2000) => ({ status, activity })

const previous: ThreadStatuses = {
  finished: seen('Running'),
  read: seen('Running'),
  lost: seen('Running'),
  asking: seen('Running'),
  repeated: seen('Done'),
  acknowledged: seen('Done'),
  archived: seen('Running'),
  unread: seen('Idle'),
  between: seen('Idle', 1000),
  restored: seen('Done'),
}

const threads = observedThreads({
  preview: false,
  threads: [
    thread('finished', { status: 'Done' }),
    thread('read', { status: 'Idle' }),
    thread('lost', { status: 'Failed' }),
    thread('asking', { status: 'Waiting' }),
    thread('repeated', { status: 'Done', lastActivityAt: 3000 }),
    thread('acknowledged', { status: 'Idle' }),
    thread('archived', { status: 'Done', archivedAt: 2500 }),
    thread('worker', { status: 'Done', coordinator: ThreadId.make('finished') }),
    thread('new', { status: 'Waiting' }),
    thread('unread', { status: 'Done' }),
    thread('between', { status: 'Done' }),
  ],
})

test('alerts once for each coordinator that changes into a status that needs attention', () => {
  expect(
    threadAlerts(threads, previous, false, sound).map(({ id, status }) => `${id} ${status}`),
  ).toEqual([
    'finished Done',
    'read Done',
    'lost Failed',
    'asking Waiting',
    'new Waiting',
    'between Done',
  ])

  expect(threadAlerts(threads, threadStatuses(threads, null), false, sound)).toEqual([])
})

test('keeps the status of a hidden thread, so its return announces nothing', () => {
  const hidden = threads.filter(({ id }) => id !== 'restored')

  const returned = observedThreads({
    preview: false,
    threads: [thread('restored', { status: 'Done' })],
  })

  expect(threadAlerts(returned, threadStatuses(hidden, previous), false, sound)).toEqual([])
})

test('attention only skips explicit and inferred completions but keeps questions, failures and usage pauses', () => {
  const current = observedThreads({
    preview: false,
    threads: [
      thread('finished', { status: 'Done', alert: { kind: 'Done', sequence: 4 } }),
      thread('between', { status: 'Done' }),
      thread('read', { status: 'Idle' }),
      thread('asking', { status: 'Waiting', alert: { kind: 'Waiting', sequence: 5, count: 1 } }),
      thread('lost', {
        status: 'Failed',
        alert: { kind: 'Failed', sequence: 6, reason: 'RunInterrupted', paused: false },
      }),
      thread('limited', {
        status: 'Failed',
        alert: { kind: 'Failed', sequence: 7, reason: 'UsageLimitReached', paused: true },
      }),
    ],
  })

  expect(threadAlerts(current, previous, false, { ...sound, attentionOnly: true })).toEqual([
    { id: ThreadId.make('asking'), status: 'Waiting' },
    { id: ThreadId.make('lost'), status: 'Failed' },
    { id: ThreadId.make('limited'), status: 'Failed' },
  ])
})

test('records hidden causes silently and alerts only for new causes on wake', () => {
  const done = { kind: 'Done', sequence: 7 } as const
  const snoozed = { state: 'Snoozed', revision: 'a', at: 5 } as const

  const hidden = observedThreads({
    preview: false,
    threads: [
      thread('timer', { status: 'Done', alert: done, lifecycle: snoozed }),
      thread('asked', { lifecycle: snoozed }),
      thread('filed', {
        status: 'Done',
        alert: done,
        lifecycle: { ...snoozed, state: 'Completed' },
      }),
    ],
  })

  const active = observedThreads({
    preview: false,
    threads: [
      thread('timer', { status: 'Done', alert: done }),
      thread('asked', { status: 'Waiting', alert: { kind: 'Waiting', sequence: 8, count: 1 } }),
      thread('filed', { status: 'Done', alert: done }),
    ],
  })

  expect(threadAlerts(hidden, {}, false, sound)).toEqual([])

  expect(threadAlerts(active, threadStatuses(hidden, null), false, sound)).toEqual([
    { id: ThreadId.make('asked'), status: 'Waiting' },
  ])
})

test('alerts for nothing before the first snapshot, in the preview, or with both alerts off', () => {
  expect(threadAlerts(threads, null, false, sound)).toEqual([])
  expect(threadAlerts(threads, previous, true, sound)).toEqual([])
  expect(threadAlerts(threads, previous, false, defaultPreferences)).toEqual([])

  expect(
    threadAlerts(threads, previous, false, { ...defaultPreferences, systemNotifications: true }),
  ).toHaveLength(6)
})

test('uses the cause sequence across resyncs, unread changes, new forms and cancellation', () => {
  const before = observedThreads({
    preview: false,
    threads: [
      thread('cancel', { alert: null }),
      thread('seen', { status: 'Idle', alert: { kind: 'Done', sequence: 9 } }),
      thread('ask', { status: 'Waiting', alert: { kind: 'Waiting', sequence: 3, count: 2 } }),
      thread('done', { status: 'Done', alert: { kind: 'Done', sequence: 7 } }),
    ],
  })

  const after = observedThreads({
    preview: false,
    threads: [
      thread('cancel', { status: 'Idle', alert: null }),
      thread('seen', {
        status: 'Done',
        lastActivityAt: 3000,
        alert: { kind: 'Done', sequence: 9 },
      }),
      thread('ask', { status: 'Waiting', alert: { kind: 'Waiting', sequence: 6, count: 2 } }),
      thread('done', { status: 'Done', alert: { kind: 'Done', sequence: 11 } }),
    ],
  })

  const preferences = { ...defaultPreferences, inAppNotifications: true }

  expect(threadAlerts(after, threadStatuses(before, null), false, preferences)).toEqual([
    { id: ThreadId.make('ask'), status: 'Waiting' },
    { id: ThreadId.make('done'), status: 'Done' },
  ])

  expect(threadAlerts(after, threadStatuses(after, null), false, preferences)).toEqual([])
})

const limited = (id: string, sequence: number, change: Partial<TeamLimitPause> = {}) =>
  thread(id, {
    status: 'Failed',
    alert: {
      kind: 'Failed',
      sequence,
      reason: 'UsageLimitReached',
      paused: true,
      teamLimit: { percent: 80, account: 'work', window: 300, resetsAt: 9_000_000, ...change },
    },
  })

const observe = (...rows: ReadonlyArray<ThreadSummary>) =>
  observedThreads({ preview: false, threads: rows })

test('a team limit alerts once for each account and window, even after its agents continue', () => {
  const pauses = observe(
    limited('api', 1),
    limited('web', 1, { resetsAt: 9_001_000 }),
    limited('review', 1, { account: 'max' }),
  )

  expect(threadAlerts(pauses, {}, false, sound).map(({ id }) => String(id))).toEqual([
    'api',
    'review',
  ])

  const continued = threadStatuses(observe(thread('api', {})), threadStatuses(pauses, {}))

  expect(threadAlerts(observe(limited('api', 9)), continued, false, sound)).toEqual([])

  expect(
    threadAlerts(observe(limited('api', 9, { resetsAt: 27_000_000 })), continued, false, sound),
  ).toHaveLength(1)
})
