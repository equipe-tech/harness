import { test } from 'bun:test'

import { Story } from 'effect/ui/testing'

import { defaultPreferences } from '../preferences.ts'
import type { Preferences } from '../preferences.ts'
import {
  DefaultModelsPageEvents,
  DefaultModelsPageMessage,
  DefaultModelsPageNoDeps,
} from './DefaultModelsPage.ts'

const preferences: Preferences = {
  ...defaultPreferences,
  models: {
    picker: ['sol', 'astra'],
    default: { model: 'sol', thinking: 'high', speed: 'fast' },
  },
}

test('clears the saved default when its model leaves the picker', () => {
  Story.start(DefaultModelsPageNoDeps, { live: true, preferences })
    .keepPending('newChat')
    .send(DefaultModelsPageMessage.Removed({ ids: ['sol', 'astra'], id: 'sol' }))
    .emitted(
      DefaultModelsPageEvents.RequestedPreferences({
        preferences: { ...preferences, models: { picker: ['astra'], default: null } },
      }),
    )
})
