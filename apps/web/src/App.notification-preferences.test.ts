import { expect, test } from 'bun:test'

import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { defaultPreferences, SavePreferences } from './settings/preferences.ts'

test('a late storage update cannot undo a local privacy edit while its save is queued', () => {
  const story = Story.start(AppNoDeps, {
    selected: null,
    initialPreferences: { ...defaultPreferences, notificationContent: 'Preview' },
  }).keepPending('workspace')

  story
    .send(AppMessage.ChangedPreferences({ preferences: defaultPreferences }))
    .keepPending(SavePreferences)
    .send(
      AppMessage.SyncedNotifications({
        notifications: {
          inAppNotifications: false,
          systemNotifications: false,
          notificationContent: 'Preview',
          completionSound: 'None',
        },
      }),
    )
    .expectExact(SavePreferences)

  expect(story.model.preferences.notificationContent).toBe('Private')

  story.resolve(SavePreferences, Component.noop).expectNone()

  expect(story.subscriptions).toContain('notification-preferences')
})

test('applies remote privacy changes without echoing a save or replacing unrelated settings', () => {
  const story = Story.start(AppNoDeps, {
    selected: null,
    initialPreferences: {
      ...defaultPreferences,
      chatWidth: 'Wide',
      notificationContent: 'Preview',
      systemNotifications: true,
    },
  }).keepPending('workspace')

  story
    .subscription(
      'notification-preferences',
      AppMessage.SyncedNotifications({
        notifications: {
          inAppNotifications: true,
          systemNotifications: true,
          notificationContent: 'Private',
          completionSound: 'Ping',
        },
      }),
    )
    .expectNone()

  expect(story.model.preferences).toMatchObject({
    chatWidth: 'Wide',
    inAppNotifications: true,
    systemNotifications: true,
    notificationContent: 'Private',
    completionSound: 'Ping',
  })
})
