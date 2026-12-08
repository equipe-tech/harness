import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { defaultPreferences } from './preferences.ts'
import { threadAlerts } from './thread-alerts.ts'

const thread = (id: string, changes: Partial<ThreadSummary>): ThreadSummary => ({
  id: ThreadId.make(id),
  project: '/work/harness',
  projectName: 'harness',
  title: id,
  provider: 'Codex',
  status: 'Done',
  lastActivityAt: 2000,
  ...changes,
})

const sound = { ...defaultPreferences, completionSound: 'Chime' as const }

const threads = [
  thread('finished', {}),
  thread('asking', { status: 'Waiting' }),
  thread('failed', { status: 'Failed' }),
  thread('running', { status: 'Running' }),
  thread('read', { status: 'Idle' }),
  thread('before-load', { lastActivityAt: 900 }),
  thread('worker', { coordinator: ThreadId.make('finished') }),
  thread('archived', { archivedAt: 2500 }),
]

test('alerts only for coordinator threads that need attention after the page loaded', () => {
  expect(
    threadAlerts({ threads, preview: false }, 1000, sound).map(
      ({ id, status }) => `${id} ${status}`,
    ),
  ).toEqual(['finished Done', 'asking Waiting', 'failed Failed'])
})

test('alerts for nothing before the first clock tick, in the preview, or with both alerts off', () => {
  expect(threadAlerts({ threads, preview: false }, null, sound)).toEqual([])
  expect(threadAlerts({ threads, preview: true }, 1000, sound)).toEqual([])
  expect(threadAlerts({ threads, preview: false }, 1000, defaultPreferences)).toEqual([])

  expect(
    threadAlerts({ threads, preview: false }, 1000, {
      ...defaultPreferences,
      systemNotifications: true,
    }),
  ).toHaveLength(3)
})
