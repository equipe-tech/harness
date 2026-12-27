import { expect, test } from 'bun:test'

import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { PlayCompletionSound } from './settings/completion-sound.ts'
import { defaultPreferences, SavePreferences } from './settings/preferences.ts'

test('a remote completion mute takes effect during an unrelated save but not over a local reversal', () => {
  const story = Story.start(AppNoDeps, {
    selected: null,
    initialPreferences: defaultPreferences,
  }).keepPending('workspace')

  const mute = AppMessage.SyncedNotifications({
    notifications: {
      inAppNotifications: false,
      systemNotifications: false,
      attentionOnly: true,
      notificationContent: 'Private',
      completionSound: 'None',
    },
  })

  const wide = { ...defaultPreferences, chatWidth: 'Wide' } as const

  story
    .send(AppMessage.ChangedPreferences({ preferences: wide }))
    .keepPending(SavePreferences)
    .subscription('pending-notification-preferences', mute)

  expect(story.model.preferences).toMatchObject({ chatWidth: 'Wide', attentionOnly: true })

  story
    .send(AppMessage.ChangedPreferences({ preferences: wide }))
    .resolve(SavePreferences, Component.noop)
    .send(mute)

  expect(story.model.preferences.attentionOnly).toBe(false)
})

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
          attentionOnly: false,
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
          attentionOnly: true,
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
    attentionOnly: true,
    notificationContent: 'Private',
    completionSound: 'Ping',
  })
})

test('stops playback when another tab mutes sound after a local save settles', () => {
  const story = Story.start(AppNoDeps, {
    selected: null,
    initialPreferences: defaultPreferences,
  }).keepPending('workspace')

  const mute = AppMessage.SyncedNotifications({
    notifications: {
      inAppNotifications: false,
      systemNotifications: false,
      attentionOnly: false,
      notificationContent: 'Private',
      completionSound: 'None',
    },
  })

  story
    .send(
      AppMessage.ChangedPreferences({
        preferences: { ...defaultPreferences, completionSound: 'Glass' },
      }),
    )
    .keepPending(SavePreferences)
    .send(mute)
    .expectExact(SavePreferences)
    .resolve(SavePreferences, Component.noop)
    .subscription('notification-preferences', mute)
    .expectExact(PlayCompletionSound.make({ sound: 'None' }))

  expect(story.model.preferences.completionSound).toBe('None')
})
