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

const previous: ThreadStatuses = {
  finished: 'Running',
  read: 'Running',
  lost: 'Running',
  asking: 'Running',
  repeated: 'Done',
  acknowledged: 'Done',
  archived: 'Running',
  unread: 'Idle',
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
  ],
})

test('alerts once for each coordinator that changes into a status that needs attention', () => {
  expect(
    threadAlerts(threads, previous, false, sound).map(({ id, status }) => `${id} ${status}`),
  ).toEqual(['finished Done', 'read Done', 'lost Failed', 'asking Waiting', 'new Waiting'])

  expect(threadAlerts(threads, threadStatuses(threads), false, sound)).toEqual([])
})

test('alerts for nothing before the first snapshot, in the preview, or with both alerts off', () => {
  expect(threadAlerts(threads, null, false, sound)).toEqual([])
  expect(threadAlerts(threads, previous, true, sound)).toEqual([])
  expect(threadAlerts(threads, previous, false, defaultPreferences)).toEqual([])

  expect(
    threadAlerts(threads, previous, false, { ...defaultPreferences, systemNotifications: true }),
  ).toHaveLength(5)
})
