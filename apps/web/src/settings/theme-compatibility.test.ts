import { expect, test } from 'bun:test'

import { Effect, Layer, Option, Schema, Struct } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import { loadPreferences, SavePreferences } from './preferences.ts'
import { builtInThemes, Palette } from './theme-colors.ts'
import { defaultThemes } from './theme-library.ts'
import type { ThemeLibrary } from './theme-library.ts'

const legacyPalette = Schema.Struct(Struct.omit(Palette.fields, ['action', 'actionForeground']))
const legacyOverrides = Schema.Array(Schema.Literals(['keyword', 'focus']))

const previousTheme = Schema.Struct({
  name: Schema.String,
  dark: legacyPalette,
  light: legacyPalette,
  overrides: Schema.Struct({ light: legacyOverrides, dark: legacyOverrides }),
})

const previousPreferences = Schema.Struct({
  theme: Schema.String,
  completionSound: Schema.String,
  systemNotifications: Schema.Boolean,
  colors: Schema.Struct({
    light: Schema.String,
    dark: Schema.String,
    contrast: Schema.Number,
    custom: Schema.Array(previousTheme),
  }),
})

const key = 'harness/preferences'
const pair = { light: 'GitHub Light', dark: 'Graphite Dark' }

const pear = (action = '#44cc66'): ThemeLibrary => ({
  ...defaultThemes,
  dark: 'Pear',
  system: pair,
  custom: [
    {
      ...builtInThemes[0],
      name: 'Pear',
      dark: { ...builtInThemes[0].dark, action, actionForeground: '#080808' },
      overrides: { light: [], dark: ['keyword', 'action', 'actionForeground'] },
    },
  ],
})

const saved = {
  dark: 'Pear',
  custom: [
    {
      name: 'Pear',
      dark: { action: '#44cc66', actionForeground: '#080808' },
      overrides: { light: [], dark: ['keyword', 'action', 'actionForeground'] },
    },
  ],
}

const rewrite = (
  colors: ThemeLibrary,
  edit: (prev: typeof previousPreferences.Type) => typeof previousPreferences.Type,
) =>
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore
    const older = KeyValueStore.toSchemaStore(store, previousPreferences)

    yield* SavePreferences.make({ colors, windowOpacity: 74, reduceMotion: 'On', accent: 'Purple' })
      .effect

    const raw = Option.getOrThrow(yield* older.get(key))

    yield* older.set(key, edit(raw))

    return yield* loadPreferences
  }).pipe(
    Effect.provide(SavePreferences.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.runPromise,
  )

test('an older tab can rewrite a theme with an action override without losing the library', async () => {
  expect(await rewrite(pear(), (raw) => ({ ...raw, systemNotifications: true }))).toMatchObject({
    systemNotifications: true,
    colors: saved,
  })
})

test('an older tab editing the same palette invalidates its previous action overrides', async () => {
  const result = await rewrite(pear(), (raw) => ({
    ...raw,
    colors: {
      ...raw.colors,
      custom: raw.colors.custom.map((theme) => ({
        ...theme,
        dark: { ...theme.dark, keyword: '#123456' },
      })),
    },
  }))

  expect(result.colors.custom[0]?.dark).toMatchObject({
    keyword: '#123456',
    action: '#e8e8e8',
    actionForeground: '#1e1e1e',
  })

  expect(result.colors.custom[0]?.overrides?.dark).toEqual(['keyword'])
})

test('legacy notification changes preserve the System pair but new theme choices supersede it', async () => {
  const fixed = { ...defaultThemes, dark: 'Dracula', system: pair }

  const untouched = await rewrite(fixed, (raw) => ({ ...raw, systemNotifications: true }))

  const changed = await rewrite(fixed, (raw) => ({
    ...raw,
    colors: { ...raw.colors, dark: 'Harness' },
  }))

  expect(untouched.colors.system).toEqual({ light: 'GitHub Light', dark: 'Graphite Dark' })
  expect(changed.colors.system).toBeUndefined()
})

test.each([
  ['deletion', defaultThemes],
  ['action edit', pear('#abcdef')],
] as const)(
  'a failed %s preserves the selected theme and its explicit action overrides',
  async (_, colors) => {
    const result = await Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore

      yield* SavePreferences.make({ colors: pear() }).effect.pipe(
        Effect.provide(SavePreferences.layer),
      )

      const failed = SavePreferences.make({ colors }).effect.pipe(
        Effect.provide(SavePreferences.layer),
        Effect.provideService(KeyValueStore.KeyValueStore, {
          ...store,
          set: (name, value) =>
            name === key
              ? Effect.fail(
                  new KeyValueStore.KeyValueStoreError({ method: 'set', message: 'Full' }),
                )
              : store.set(name, value),
        }),
      )

      return { reason: yield* Effect.flip(failed), restored: yield* loadPreferences }
    }).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.runPromise)

    expect(result.reason).toBe('Unsaved')
    expect(result.restored.colors).toMatchObject(saved)
  },
)

test('a legacy System switch restores the active Day and Night choices and glass settings', async () => {
  const restored = await rewrite({ ...defaultThemes, dark: 'Dracula', system: pair }, (raw) => ({
    ...raw,
    theme: 'System',
  }))

  expect(restored).toMatchObject({
    theme: 'System',
    colors: { light: 'GitHub Light', dark: 'Graphite Dark' },
    accent: 'Purple',
    windowOpacity: 74,
    reduceMotion: 'On',
  })

  expect(restored.colors.system).toBeUndefined()
})

test('another reader sees the last committed theme while an action-only write is pending', async () => {
  const result = await Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    yield* SavePreferences.make({ colors: pear() }).effect.pipe(
      Effect.provide(SavePreferences.layer),
    )

    let seen: string | undefined

    yield* SavePreferences.make({ colors: pear('#abcdef') }).effect.pipe(
      Effect.provide(SavePreferences.layer),
      Effect.provideService(KeyValueStore.KeyValueStore, {
        ...store,
        set: (name, value) =>
          Effect.gen(function* () {
            if (name === key) {
              const visible = yield* loadPreferences.pipe(
                Effect.provideService(KeyValueStore.KeyValueStore, store),
              )

              seen = visible.colors.custom[0]?.dark.action
            }

            yield* store.set(name, value)
          }),
      }),
    )

    return { seen, final: (yield* loadPreferences).colors.custom[0]?.dark.action }
  }).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.runPromise)

  expect(result).toEqual({ seen: '#44cc66', final: '#abcdef' })
})
