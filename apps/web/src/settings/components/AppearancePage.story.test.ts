import { expect, test } from 'bun:test'

import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { RemoveBackgroundImage } from '../background-image.ts'
import { defaultBackground } from '../background.ts'
import { defaultPreferences } from '../preferences.ts'
import {
  AppearancePageEvents,
  AppearancePageMessage,
  AppearancePageNoDeps,
} from './AppearancePage.ts'

const preferences: typeof defaultPreferences = {
  ...defaultPreferences,
  background: { ...defaultBackground, zoom: 180, focusX: 20, focusY: 70 },
  chatWidth: 'Wide',
  workDisplay: 'Recent',
}

const image = new Blob(['saved'], { type: 'image/jpeg' })

const savedFraming = { zoom: 180, focusX: 20, focusY: 70 }

test('only clears the wallpaper after the browser accepts removal', () => {
  const story = Story.start(AppearancePageNoDeps, { preferences, image })

  story.send(AppearancePageMessage.ClickedRemoveImage())

  expect(story.current.emitted).toEqual([])

  story.fail(RemoveBackgroundImage, 'RemovalFailed')

  expect(story.current.emitted).toEqual([])
  expect(story.model.failure).toBe('RemovalFailed')
  expect(story.model.reading).toBe(false)

  story.send(AppearancePageMessage.ClickedRemoveImage())

  expect(story.current.emitted).toEqual([])

  story
    .resolve(RemoveBackgroundImage, Component.noop)
    .emitted(AppearancePageEvents.ChangedImage({ image: null }))
})

test('choosing a work display closes the menu and preserves the other preferences', () => {
  const story = Story.start(AppearancePageNoDeps, { preferences, image })

  story
    .send(AppearancePageMessage.ChangedWorkDisplayMenu({ open: true }))
    .send(AppearancePageMessage.PickedWorkDisplay({ workDisplay: 'Zen' }))
    .emitted(
      AppearancePageEvents.RequestedPreferences({
        preferences: { ...preferences, workDisplay: 'Zen' },
      }),
    )

  expect(story.model.workDisplayMenu).toBe(false)
})

test('keeps the theme and saved crop when switching chat width to Wide', () => {
  Story.start(AppearancePageNoDeps, {
    preferences: { ...preferences, theme: 'Light', chatWidth: 'Default' },
    image,
  })
    .send(AppearancePageMessage.PickedChatWidth({ chatWidth: 'Wide' }))
    .emitted(
      AppearancePageEvents.RequestedPreferences({
        preferences: {
          ...preferences,
          theme: 'Light',
          chatWidth: 'Wide',
          background: { ...defaultBackground, zoom: 180, focusX: 20, focusY: 70 },
        },
      }),
    )
})

test('discards an edited crop on Cancel and reopens it at the saved framing', () => {
  const story = Story.start(AppearancePageNoDeps, { preferences, image })

  story
    .send(AppearancePageMessage.OpenedCrop())
    .send(AppearancePageMessage.MovedFraming({ key: 'zoom', value: 260 }))
    .send(AppearancePageMessage.MovedFraming({ key: 'focusX', value: 90 }))
    .send(AppearancePageMessage.ClosedCrop())
    .expectNone()

  expect(story.model.crop).toBeNull()

  story.send(AppearancePageMessage.OpenedCrop())

  expect(story.model.crop).toEqual(savedFraming)
})

test('closes the crop draft when a replacement image is saved', () => {
  const replacement = new Blob(['replacement'], { type: 'image/jpeg' })
  const story = Story.start(AppearancePageNoDeps, { preferences, image })

  story
    .send(AppearancePageMessage.OpenedCrop())
    .send(AppearancePageMessage.MovedFraming({ key: 'focusY', value: 10 }))
    .send(AppearancePageMessage.SavedImage({ image: replacement }))
    .emitted(
      AppearancePageEvents.ChangedImage({ image: replacement }),
      AppearancePageEvents.RequestedPreferences({
        preferences: {
          ...preferences,
          background: { ...preferences.background, zoom: 100, focusX: 50, focusY: 50 },
        },
      }),
    )

  expect(story.model.crop).toBeNull()

  story.send(AppearancePageMessage.AppliedCrop()).expectNone()
})
