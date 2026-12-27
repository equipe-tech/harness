import { expect, test } from 'bun:test'

import { Effect, Layer, Option, Schema, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import {
  loadPreferences,
  notificationChanges,
  SavePreferences,
  savePreferences,
} from './preferences.ts'
import { builtInThemes } from './theme-colors.ts'
import { defaultUsage, pinnedAccounts, usageCards } from './usage-preferences.ts'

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
      attentionOnly: true,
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
    attentionOnly: true,
    completionSound: 'Glass',
  })

  expect(result.muted).toMatchObject({
    chatWidth: 'Wide',
    completionSound: 'None',
    attentionOnly: true,
  })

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

test('two tabs that each change one terminal choice keep both, and a reset replaces them all', async () => {
  const { merged, reset } = await Effect.gen(function* () {
    const opened = yield* loadPreferences
    const { terminal } = opened

    yield* savePreferences(opened, { ...opened, terminal: { ...terminal, theme: 'Dracula' } })
      .effect

    const resized = { ...opened, terminal: { ...terminal, fontSize: 18 } }

    yield* savePreferences(opened, resized).effect

    const merged = yield* loadPreferences

    yield* savePreferences(resized, opened).effect

    return { merged, reset: yield* loadPreferences }
  }).pipe(
    Effect.provide(SavePreferences.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.runPromise,
  )

  expect(merged.terminal).toMatchObject({ theme: 'Dracula', fontSize: 18 })

  expect(reset.terminal).toMatchObject({ theme: 'Harness', fontSize: 12 })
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

    yield* SavePreferences.make({ attentionOnly: true }).effect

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
    attentionOnly: true,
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

    yield* SavePreferences.make({ attentionOnly: true }).effect

    const muted = yield* Stream.runCollect(
      notificationChanges(Stream.make('harness/attention-only')),
    )

    yield* SavePreferences.make({ attentionOnly: false }).effect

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

    return [...saved, ...muted, ...sound, ...cleared]
  }).pipe(
    Effect.provide(SavePreferences.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.runPromise,
  )

  expect(changes).toEqual([
    {
      inAppNotifications: false,
      systemNotifications: true,
      attentionOnly: false,
      notificationContent: 'Private',
      completionSound: 'Ping',
    },
    {
      inAppNotifications: false,
      systemNotifications: true,
      attentionOnly: true,
      notificationContent: 'Private',
      completionSound: 'Ping',
    },
    {
      inAppNotifications: false,
      systemNotifications: true,
      attentionOnly: false,
      notificationContent: 'Private',
      completionSound: 'Wire',
    },
    {
      inAppNotifications: false,
      systemNotifications: false,
      attentionOnly: false,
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
    terminal: {
      theme: 'Harness',
      font: '',
      fontSize: 12,
      lineHeight: 120,
      cursor: 'Block',
      cursorBlink: true,
      scrollback: 5,
    },
    composerStyle: 'Rounded',
    inAppNotifications: false,
    systemNotifications: true,
    attentionOnly: false,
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
    usage: {
      sidebar: true,
      sidebarPercentages: false,
      percentages: 'Used',
      pins: null,
      order: [],
    },
    models: { default: null, picker: null },
    skillsInSlashMenu: true,
    escapeStopsRun: false,
    startInNewWorktree: true,
    startFromRemote: false,
    workDisplay: 'Summary',
    dithering: true,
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

test('an unknown composer style or terminal theme falls back alone and keeps the other preferences', async () => {
  const preferences = await stored(
    JSON.stringify({
      theme: 'Light',
      composerStyle: 'Retired',
      terminal: {
        theme: 'Retired',
        font: '',
        fontSize: 14,
        lineHeight: 120,
        cursor: 'Block',
        cursorBlink: true,
        scrollback: 5,
      },
      chatWidth: 'Wide',
      systemNotifications: true,
      completionSound: 'Ping',
    }),
  )

  expect(preferences).toMatchObject({
    theme: 'Light',
    composerStyle: 'Rounded',
    terminal: { theme: 'Harness', fontSize: 12 },
    chatWidth: 'Wide',
    systemNotifications: true,
    completionSound: 'Ping',
  })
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

const tightest = (...input: Parameters<typeof usageCards>) =>
  pinnedAccounts(usageCards(...input)).map((account) => account.tightest.value)

test('shows the tightest live window and moves to the next one at reset without a new reading', () => {
  expect(tightest(accounts, defaultUsage, 499_999)).toEqual(['32% used'])
  expect(tightest(accounts, defaultUsage, 500_000)).toEqual(['14% used'])
})

test('a full model window reaches the sidebar only when pinned', () => {
  const window = { observedAt: 0, resetsAt: 900_000 }

  const claude = [
    {
      provider: 'Claude',
      id: 'studio',
      label: 'Studio',
      windows: [
        { ...window, window: 'five_hour', usedPercent: 12 },
        { ...window, window: 'seven_day', usedPercent: 40 },
        { ...window, window: 'seven_day_opus', usedPercent: 100 },
      ],
    },
  ] as const

  const remaining = { ...defaultUsage, percentages: 'Remaining' } as const

  const pins = ['["Claude","studio","five_hour"]', '["Claude","studio","seven_day_opus"]']

  expect(tightest(claude, remaining, 0)).toEqual(['60% remaining'])
  expect(tightest(claude, { ...remaining, pins }, 0)).toEqual(['0% remaining'])
  expect(tightest(claude, { ...remaining, pins: [] }, 0)).toEqual([])

  const modelOnly = claude.map((account) => ({ ...account, windows: account.windows.slice(2) }))

  expect(tightest(modelOnly, remaining, 0)).toEqual([])
})

test('an older tab keeps the sidebar percentages that another tab turned on', async () => {
  const saved = await Effect.gen(function* () {
    const stale = yield* loadPreferences

    const edit = (usage: Partial<typeof defaultUsage>) =>
      savePreferences(stale, { ...stale, usage: { ...stale.usage, ...usage } }).effect

    yield* edit({ sidebarPercentages: true })

    yield* edit({ percentages: 'Remaining' })

    return yield* loadPreferences
  }).pipe(
    Effect.provide(SavePreferences.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.runPromise,
  )

  expect(saved.usage).toEqual({
    sidebar: true,
    sidebarPercentages: true,
    percentages: 'Remaining',
    pins: null,
    order: [],
  })
})
