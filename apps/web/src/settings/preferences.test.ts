import { expect, test } from 'bun:test'

import { Effect } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import { loadPreferences } from './preferences.ts'

const stored = (value: string) =>
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    yield* store.set('harness/preferences', value)

    return yield* loadPreferences
  }).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.runPromise)

test('keeps the saved theme and sound of a record saved before background, model, and composer settings', async () => {
  const preferences = await stored(
    JSON.stringify({ theme: 'Light', systemNotifications: true, completionSound: 'Ping' }),
  )

  expect(preferences).toEqual({
    theme: 'Light',
    systemNotifications: true,
    completionSound: 'Ping',
    background: {
      effect: 'None',
      brightness: 100,
      blur: 0,
      imageOpacity: 100,
      bottomFade: 100,
      overlayOpacity: 0,
      inputOpacity: 100,
      zoom: 100,
      focusX: 50,
      focusY: 50,
    },
    models: { default: null, picker: null },
    skillsInSlashMenu: true,
    escapeStopsRun: false,
  })
})
