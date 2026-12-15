import { test } from 'bun:test'

import { HtmlScene } from 'effect/ui/html/testing'

import { AppMessage } from './app-state.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { UsagePage } from './settings/components/UsagePage.ts'
import { defaultPreferences } from './settings/preferences.ts'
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
