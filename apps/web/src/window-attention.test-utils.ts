import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Subscription } from 'effect/ui'

import { threadSummary } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { defaultPreferences } from './settings/preferences.ts'
import type { Preferences } from './settings/preferences.ts'
import type { EnvironmentDirectory } from './workspace/environment-directory.ts'

export const id = ThreadId.make('shared')
export const inputId = InputId.make('original')
export const calm = threadSummary({ id, title: 'Import customers' })

export const waiting = (sequence: number): ThreadSummary => ({
  ...calm,
  status: 'Waiting',
  alert: { kind: 'Waiting', count: 1, sequence },
})

type Entry = EnvironmentDirectory['entries'][number]

export const entry = (name: string, changes: Partial<Entry> = {}): Entry => ({
  id: name.toLowerCase(),
  name,
  threads: [],
  projects: [],
  state: 'Online',
  stale: false,
  ...changes,
})

export const directory = (
  active: string,
  ...entries: ReadonlyArray<Entry>
): EnvironmentDirectory => ({
  active,
  entries: [entry('Local'), ...entries],
  preparing: null,
})

export const studio = directory('studio', entry('Studio'))

export const preferences: Preferences = {
  ...defaultPreferences,
  inAppNotifications: true,
  systemNotifications: true,
}

export const moved = (parked: boolean, place = studio) =>
  AppMessage.ReceivedEnvironments({ directory: place, parked, focused: true })

export const sendsKey = (issues: ReadonlyArray<unknown>) =>
  Subscription.keyOf(`sends-${JSON.stringify(issues)}`)

export const sendsOf = (story: { readonly subscriptions: ReadonlyArray<string> }) =>
  story.subscriptions.filter((key) => key.startsWith('sends-'))
