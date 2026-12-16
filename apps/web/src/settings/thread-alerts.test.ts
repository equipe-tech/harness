import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { defaultPreferences } from './preferences.ts'
import { observedThreads, threadAlerts, threadStatuses } from './thread-alerts.ts'
import type { ThreadStatuses } from './thread-alerts.ts'

const thread = (id: string, changes: Partial<ThreadSummary>): ThreadSummary => ({
  id: ThreadId.make(id),
  project: '/work/harness',
  projectName: 'harness',
  title: id,
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: 2000,
  ...changes,
})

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
