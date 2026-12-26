import { expect, test } from 'bun:test'

import { Effect, Layer, Option, Schema, Stream, Struct } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import {
  loadPreferences,
  notificationChanges,
  SavePreferences,
  savePreferences,
} from './preferences.ts'
import { builtInThemes, Palette } from './theme-colors.ts'
import { defaultUsage, usageCards } from './usage-preferences.ts'

const stored = (value: string) =>
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    yield* store.set('harness/preferences', value)

    return yield* loadPreferences
  }).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.runPromise)

test('an older tab can edit settings without resetting preferences or losing the selected sound', async () => {
  const result = await Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    const previous = KeyValueStore.toSchemaStore(
      store,
      Schema.Struct({
        theme: Schema.String,
        systemNotifications: Schema.Boolean,
        completionSound: Schema.Literals(['None', 'Chime', 'Ping']),
      }),
    )

    yield* SavePreferences.make({
      theme: 'Light',
      systemNotifications: true,
      completionSound: 'Glass',
    }).effect

    const saved = Option.getOrThrow(yield* previous.get('harness/preferences'))

    yield* previous.set('harness/preferences', { ...saved, theme: 'System' })

    const edited = yield* loadPreferences

    yield* previous.set('harness/preferences', { ...saved, completionSound: 'None' })

    yield* SavePreferences.make({ chatWidth: 'Wide' }).effect

    const muted = yield* loadPreferences

    yield* SavePreferences.make({ completionSound: 'Chime' }).effect

    return { saved, edited, muted, restored: yield* loadPreferences }
  }).pipe(
    Effect.provide(SavePreferences.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.runPromise,
  )

  expect(result.saved).toEqual({
    theme: 'Light',
    systemNotifications: true,
    completionSound: 'Chime',
  })

  expect(result.edited).toMatchObject({
    theme: 'System',
    systemNotifications: true,
    completionSound: 'Glass',
  })

  expect(result.muted).toMatchObject({ chatWidth: 'Wide', completionSound: 'None' })
  expect(result.restored.completionSound).toBe('Chime')
})

test('two tabs that each flip one checkout switch keep both changes', async () => {
  const saved = await Effect.gen(function* () {
    const opened = yield* loadPreferences

    yield* savePreferences(opened, { ...opened, startInNewWorktree: false }).effect

    yield* savePreferences(opened, { ...opened, startFromRemote: true }).effect

    return yield* loadPreferences
  }).pipe(
    Effect.provide(SavePreferences.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.runPromise,
  )

  expect(saved).toMatchObject({ startInNewWorktree: false, startFromRemote: true })
})

test('queued edits cannot restore another tab’s revoked system channel or preview content', async () => {
  const saved = await Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    yield* store.set(
      'harness/preferences',
      JSON.stringify({
        theme: 'Dark',
        systemNotifications: true,
        notificationContent: 'Preview',
        completionSound: 'None',
      }),
    )

    const previous = yield* loadPreferences
    const edit = savePreferences(previous, { ...previous, completionSound: 'Chime' })

    yield* store.set(
      'harness/preferences',
      JSON.stringify({
        theme: 'Light',
        systemNotifications: false,
        notificationContent: 'Private',
        inAppNotifications: true,
        completionSound: 'None',
      }),
    )

    yield* edit.effect

    return yield* loadPreferences
  }).pipe(
    Effect.provide(SavePreferences.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.runPromise,
  )

  expect(saved).toMatchObject({
    theme: 'Light',
    systemNotifications: false,
    notificationContent: 'Private',
    inAppNotifications: true,
    completionSound: 'Chime',
  })
})

test('sync ignores other keys and resets only notification preferences on storage clear', async () => {
  const changes = await Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    yield* store.set(
      'harness/preferences',
      JSON.stringify({
        theme: 'Light',
        systemNotifications: true,
        completionSound: 'Ping',
      }),
    )

    const saved = yield* Stream.runCollect(
      notificationChanges(Stream.make('harness/drafts/x', 'harness/preferences')),
    )

    yield* store.set(
      'harness/preferences',
      JSON.stringify({ theme: 'Light', systemNotifications: true, completionSound: 'Chime' }),
    )

    yield* store.set('harness/completion-sound', 'Wire')

    const sound = yield* Stream.runCollect(
      notificationChanges(Stream.make('harness/completion-sound')),
    )

    yield* store.clear

    const cleared = yield* Stream.runCollect(notificationChanges(Stream.make(null)))

    return [...saved, ...sound, ...cleared]
  }).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.runPromise)

  expect(changes).toEqual([
    {
      inAppNotifications: false,
      systemNotifications: true,
      notificationContent: 'Private',
      completionSound: 'Ping',
    },
    {
      inAppNotifications: false,
      systemNotifications: true,
      notificationContent: 'Private',
      completionSound: 'Wire',
    },
    {
      inAppNotifications: false,
      systemNotifications: false,
      notificationContent: 'Private',
      completionSound: 'None',
    },
  ])
})

test('preserves older browser preferences and fills in missing settings', async () => {
  const preferences = await stored(
    JSON.stringify({ theme: 'Light', systemNotifications: true, completionSound: 'Ping' }),
  )

  expect(preferences).toEqual({
    theme: 'Light',
    accent: 'Theme',
    windowOpacity: 85,
    reduceMotion: 'System',
    colors: { light: 'Harness', dark: 'Harness', contrast: 100, custom: [] },
    chatWidth: 'Default',
    inAppNotifications: false,
    systemNotifications: true,
    notificationContent: 'Private',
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
    usage: { sidebar: true, percentages: 'Used', pins: null, order: [] },
    models: { default: null, picker: null },
    skillsInSlashMenu: true,
    escapeStopsRun: false,
    startInNewWorktree: true,
    startFromRemote: false,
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

test('discards an invalid custom palette without resetting unrelated browser preferences', async () => {
  const preferences = await stored(
    JSON.stringify({
      theme: 'System',
      colors: {
        light: 'Harness',
        dark: 'Bad import',
        contrast: 100,
        custom: [{ name: 'Bad import', dark: { canvas: 'url(remote)' } }],
      },
      chatWidth: 'Wide',
      systemNotifications: true,
      completionSound: 'Ping',
    }),
  )

  expect(preferences.colors).toEqual({
    light: 'Harness',
    dark: 'Harness',
    contrast: 100,
    custom: [],
  })

  expect(preferences.chatWidth).toBe('Wide')
  expect(preferences.theme).toBe('System')
})

test('a newly bundled name cannot hide a saved theme or reset either mode', async () => {
  const existing = { ...builtInThemes[0], name: 'T3 Chat' }

  const preferences = await stored(
    JSON.stringify({
      theme: 'System',
      systemNotifications: false,
      completionSound: 'None',
      colors: {
        light: 'Iris',
        dark: 'T3 Chat',
        contrast: 104,
        custom: [existing, { ...existing, name: 'T3 Chat copy' }],
      },
    }),
  )

  expect(preferences.colors.dark).toBe('T3 Chat copy 2')
  expect(preferences.colors.light).toBe('Iris')
  expect(preferences.colors.contrast).toBe(104)

  expect(preferences.colors.custom.map(({ name }) => name)).toEqual([
    'T3 Chat copy 2',
    'T3 Chat copy',
  ])
})

const accounts = [
  {
    provider: 'Codex',
    id: 'lab',
    label: 'Lab',
    windows: [
      { window: 300, usedPercent: 32, observedAt: 0, resetsAt: 500_000 },
      { window: 10_080, usedPercent: 14, observedAt: 0, resetsAt: 900_000 },
    ],
  },
] as const

test('keeps live windows unpinned when the stored selection is empty', async () => {
  const preferences = await stored(
    JSON.stringify({
      theme: 'Dark',
      systemNotifications: false,
      completionSound: 'None',
      usage: { sidebar: true, percentages: 'Used', pins: [], order: [] },
    }),
  )

  const { cards, selected } = usageCards(accounts, preferences.usage, 500_000)

  expect(cards[0]?.windows.map(({ value }) => value)).toEqual(['14% used'])
  expect(selected).toEqual([])
})

test('moves the default pin to the next live window at reset without a new reading', () => {
  expect(usageCards(accounts, defaultUsage, 499_999).selected).toEqual(['["Codex","lab",300]'])
  expect(usageCards(accounts, defaultUsage, 500_000).selected).toEqual(['["Codex","lab",10080]'])
})

test('an older tab can rewrite a theme with an action override without losing the library', async () => {
  const legacyPalette = Schema.Struct(Struct.omit(Palette.fields, ['action', 'actionForeground']))
  const legacyOverrides = Schema.Array(Schema.Literals(['keyword', 'focus']))

  const previousTheme = Schema.Struct({
    name: Schema.String,
    dark: legacyPalette,
    light: legacyPalette,
    overrides: Schema.Struct({ light: legacyOverrides, dark: legacyOverrides }),
  })

  const restored = await Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    const older = KeyValueStore.toSchemaStore(
      store,
      Schema.Struct({
        theme: Schema.String,
        completionSound: Schema.String,
        systemNotifications: Schema.Boolean,
        colors: Schema.Struct({
          light: Schema.String,
          dark: Schema.String,
          contrast: Schema.Number,
          custom: Schema.Array(previousTheme),
        }),
      }),
    )

    const base = builtInThemes[0]

    yield* SavePreferences.make({
      colors: {
        dark: 'Pear',
        light: 'Harness',
        contrast: 100,
        custom: [
          {
            ...base,
            name: 'Pear',
            dark: { ...base.dark, action: '#44cc66', actionForeground: '#080808' },
            overrides: { light: [], dark: ['keyword', 'action', 'actionForeground'] },
          },
        ],
      },
    }).effect

    const raw = Option.getOrThrow(yield* older.get('harness/preferences'))

    yield* older.set('harness/preferences', { ...raw, systemNotifications: true })

    return yield* loadPreferences
  }).pipe(
    Effect.provide(SavePreferences.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.runPromise,
  )

  expect(restored).toMatchObject({
    systemNotifications: true,
    colors: {
      dark: 'Pear',
      custom: [
        {
          name: 'Pear',
          dark: { action: '#44cc66', actionForeground: '#080808' },
          overrides: { light: [], dark: ['keyword', 'action', 'actionForeground'] },
        },
      ],
    },
  })
})
