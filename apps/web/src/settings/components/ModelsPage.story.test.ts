import { test } from 'bun:test'

import { Story } from 'effect/ui/testing'

import { defaultPreferences } from '../preferences.ts'
import type { Preferences } from '../preferences.ts'
import { ModelsPageEvents, ModelsPageMessage, ModelsPageNoDeps } from './ModelsPage.ts'

const preferences: Preferences = {
  ...defaultPreferences,
  models: {
    picker: ['sol', 'astra'],
    default: { model: 'sol', thinking: 'high', speed: 'fast' },
  },
}

test('clears the saved default when its model leaves the picker', () => {
  Story.start(ModelsPageNoDeps, { live: true, preferences })
    .keepPending('newChat')
    .send(ModelsPageMessage.Removed({ ids: ['sol', 'astra'], id: 'sol' }))
    .emitted(
      ModelsPageEvents.RequestedPreferences({
        preferences: { ...preferences, models: { picker: ['astra'], default: null } },
      }),
    )
})
