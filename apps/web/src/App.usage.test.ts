import { test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { UsagePage } from './settings/components/UsagePage.ts'
import { defaultPreferences } from './settings/preferences.ts'
import type { QuotaNotice } from './settings/quota-alerts.ts'
import { AnnounceQuota } from './settings/quota-alerts.ts'

test('suppresses foreground quota notices while the sidebar Usage dialog is open', () => {
  const quota = { tag: 'quota:weekly', body: '90% used' }
  const notice = AppMessage.ObservedQuota(quota)

  HtmlScene.start(AppNoDeps, {
    selected: null,
    initialPreferences: {
      ...defaultPreferences,
      inAppNotifications: true,
      systemNotifications: true,
    },
  })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [], preview: false })
    .keepPending('projects')
    .childEmit(UsagePage, { _tag: 'RequestedDialog', open: true })
    .subscription('quota-observations', notice)
    .expectNone()
    .fireWindow('blur')
    .subscription('quota-observations', notice)
    .expectExact(AnnounceQuota.make({ ...quota, channel: 'System' }))
    .resolve(AnnounceQuota, false)
    .fireWindow('focus')
    .childEmit(UsagePage, { _tag: 'RequestedDialog', open: false })
    .subscription('quota-observations', notice)
    .expectExact(AnnounceQuota.make({ ...quota, channel: 'Toast' }))
})

test('shows a quota toast over the Tokens view and only suppresses it over Limits', () => {
  const quota = { tag: 'quota:weekly', body: '90% used' }
  const notice = AppMessage.ObservedQuota(quota)

  Story.start(AppNoDeps, {
    selected: null,
    initialPreferences: { ...defaultPreferences, inAppNotifications: true },
  })
    .loaded('workspace', { threads: [], preview: false })
    .keepPending('projects')
    .send(AppMessage.PickedSettingsArea({ area: 'Usage' }))
    .send(AppMessage.PickedUsageView({ view: 'Limits' }))
    .subscription('quota-observations', notice)
    .expectNone()
    .send(AppMessage.PickedUsageView({ view: 'Tokens' }))
    .subscription('quota-observations', notice)
    .expectExact(AnnounceQuota.make({ ...quota, channel: 'Toast' }))
})

test('only a visible pause for the same provider, account, window and reset replaces a quota toast', () => {
  const id = ThreadId.make('paused')

  const row = {
    id,
    title: 'Review',
    project: '/work',
    projectName: 'Work',
    provider: 'Claude',
    lastActivityAt: 100,
    status: 'Failed',
    alert: { kind: 'Failed', reason: 'UsageLimitReached', paused: true, sequence: 4 },
  } as const

  const pause = { runId: RunId.make('run'), account: 'work', stopSequence: 4 }
  const schedule = { token: 'scheduled', window: 'seven_day_opus', resetsAt: 500 }
  const detail = { ...threadDetail(row), model: 'claude-opus-4', sequence: 4 }
  const quota = { tag: 'quota:limit', body: '100% used' }

  const match = {
    provider: 'Claude',
    account: 'work',
    window: 'seven_day_opus',
    resetsAt: 500,
  } as const

  const observed = (exhausted: NonNullable<typeof QuotaNotice.Type.exhausted>) =>
    AppMessage.ObservedQuota({ ...quota, exhausted })

  const toast = AnnounceQuota.make({ ...quota, channel: 'Toast' })

  const story = Story.start(AppNoDeps, {
    selected: id,
    initialPreferences: { ...defaultPreferences, inAppNotifications: true },
  })
    .loaded('workspace', { threads: [row], preview: false })
    .loaded('thread', { ...detail, quotaResume: { ...pause, schedule } })
    .send(observed(match))
    .expectNone()

  for (const other of [
    { ...match, provider: 'Codex' as const },
    { ...match, account: 'replacement' },
    { ...match, window: 'seven_day_sonnet' },
    { ...match, resetsAt: 800 },
  ]) {
    story.send(observed(other)).expectExact(toast).resolve(AnnounceQuota, false)
  }

  story
    .loaded('thread', { ...detail, quotaResume: pause })
    .send(observed(match))
    .expectExact(toast)
})
