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

test('preserves older browser preferences and fills in missing settings', async () => {
  const preferences = await stored(
    JSON.stringify({ theme: 'Light', systemNotifications: true, completionSound: 'Ping' }),
  )

  expect(preferences).toEqual({
    theme: 'Light',
    chatWidth: 'Default',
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
      ditherSize: 2,
      ditherStrength: 100,
      ditherContrast: 55,
    },
    models: { default: null, picker: null },
    skillsInSlashMenu: true,
    escapeStopsRun: false,
    workDisplay: 'Summary',
  })
})

test('keeps a stored background without dither levels and adds their defaults', async () => {
  const background = {
    effect: 'Grain' as const,
    brightness: 80,
    blur: 4,
    imageOpacity: 90,
    bottomFade: 40,
    overlayOpacity: 10,
    inputOpacity: 70,
    zoom: 150,
    focusX: 30,
    focusY: 60,
  }

  const preferences = await stored(
    JSON.stringify({
      theme: 'Light',
      systemNotifications: false,
      completionSound: 'None',
      background,
    }),
  )

  expect(preferences.background).toEqual({
    ...background,
    ditherSize: 2,
    ditherStrength: 100,
    ditherContrast: 55,
  })
})
