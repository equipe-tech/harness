import { test } from 'bun:test'

import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { defaultPreferences } from '../preferences.ts'
import { NotificationsPage } from './NotificationsPage.ts'

test('enables in-app alerts even when the browser blocks system notifications', () => {
  const preferences = {
    ...defaultPreferences,
    systemNotifications: true,
    completionSound: 'Ping',
    notificationContent: 'Names',
  } as const

  HtmlScene.start(NotificationsPage, { preferences })
    .subscription('notification-access', { _tag: 'ChangedAccess', access: 'Denied' })
    .expect(HtmlLocator.role('switch', { name: 'System notifications' }))
    .toBeDisabled()
    .click(HtmlLocator.role('switch', { name: 'In-app notifications' }))
    .emitted({
      _tag: 'RequestedPreferences',
      preferences: { ...preferences, inAppNotifications: true },
    })
})
