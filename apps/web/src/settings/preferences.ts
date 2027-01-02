import { Effect, Equal, Option, Schema, Stream, Struct } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Command } from 'effect/ui'

import { defaultReadAloud, ReadAloudPreferences } from '../read-aloud/read-aloud-preferences.ts'
import { Background, defaultBackground } from './background.ts'
import type { CheckoutDefaults } from './checkout-defaults.ts'
import { ModelPreferences, noModelPreferences } from './model-preferences.ts'
import { quickAccentVariables } from './quick-accent.ts'
import { withStorageLock } from './storage-lock.ts'
import { defaultTerminal, TerminalPreferences } from './terminal-preferences.ts'
import { Accent, swatches } from './theme-accent.ts'
import { themeProperties, themeVariables } from './theme-colors.ts'
import { themeCompatibility } from './theme-compatibility.ts'
import { defaultThemes, selectedTheme, ThemeLibrary } from './theme-library.ts'
import { defaultUsage, UsagePreferences } from './usage-preferences.ts'
import { applyWindow, nativeGlass, ReduceMotion, WindowOpacity } from './window-appearance.ts'

export const Theme = Schema.Literals(['System', 'Light', 'Dark'])

export type Theme = typeof Theme.Type

export const ChatWidth = Schema.Literals(['Default', 'Wide'])

const defaultChatWidth = 'Default'

export const ComposerStyle = Schema.Literals(['Rounded', 'Squared', 'Soft'])

const defaultComposerStyle = 'Rounded' as const

export const NotificationContent = Schema.Literals(['Private', 'Names', 'Preview'])

export type NotificationContent = typeof NotificationContent.Type

const defaultNotificationContent = 'Private'

const extraSounds = Schema.Literals(['Glass', 'Felt', 'Wire'])
const isExtraSound = Schema.is(extraSounds)

export const CompletionSound = Schema.Literals(['None', 'Chime', 'Ping', ...extraSounds.literals])

export type CompletionSound = typeof CompletionSound.Type

export const WorkDisplay = Schema.Literals(['Summary', 'Recent', 'Full', 'Zen'])

export type WorkDisplay = typeof WorkDisplay.Type

const defaultWorkDisplay = 'Summary'

export const Preferences = Schema.Struct({
  theme: Theme,
  accent: Accent,
  windowOpacity: WindowOpacity,
  reduceMotion: ReduceMotion,
  colors: ThemeLibrary.pipe(
    Schema.catchDecoding(() => Effect.succeed(Option.some(defaultThemes))),
    Schema.withDecodingDefaultKey(Effect.succeed(defaultThemes)),
  ),
  chatWidth: ChatWidth.pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultChatWidth))),
  composerStyle: ComposerStyle.pipe(
    Schema.catchDecoding(() => Effect.succeed(Option.some(defaultComposerStyle))),
    Schema.withDecodingDefaultKey(Effect.succeed(defaultComposerStyle)),
  ),
  inAppNotifications: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  systemNotifications: Schema.Boolean,
  attentionOnly: Schema.Boolean,
  notificationContent: NotificationContent.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(defaultNotificationContent)),
  ),
  completionSound: CompletionSound,
  background: Background.pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultBackground))),
  usage: UsagePreferences.pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultUsage))),
  models: ModelPreferences.pipe(Schema.withDecodingDefaultKey(Effect.succeed(noModelPreferences))),
  skillsInSlashMenu: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  escapeStopsRun: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  startInNewWorktree: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  startFromRemote: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  terminal: TerminalPreferences.pipe(
    Schema.catchDecoding(() => Effect.succeed(Option.some(defaultTerminal))),
    Schema.withDecodingDefaultKey(Effect.succeed(defaultTerminal)),
  ),
  workDisplay: WorkDisplay.pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultWorkDisplay))),
  dithering: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  readAloud: ReadAloudPreferences.pipe(
    Schema.catchDecoding(() => Effect.succeed(Option.some(defaultReadAloud))),
    Schema.withDecodingDefaultKey(Effect.succeed(defaultReadAloud)),
  ),
})

export type Preferences = typeof Preferences.Type

export const NotificationPreferences = Preferences.mapFields(
  Struct.pick([
    'inAppNotifications',
    'systemNotifications',
    'attentionOnly',
    'notificationContent',
    'completionSound',
  ]),
)

export const notificationPreferences = (
  preferences: Preferences,
): typeof NotificationPreferences.Type =>
  Struct.pick(preferences, Struct.keys(NotificationPreferences.fields))

export const defaultPreferences: Preferences = {
  theme: 'Dark',
  accent: 'Theme',
  windowOpacity: 85,
  reduceMotion: 'System',
  colors: defaultThemes,
  chatWidth: defaultChatWidth,
  composerStyle: defaultComposerStyle,
  inAppNotifications: false,
  systemNotifications: false,
  attentionOnly: false,
  notificationContent: defaultNotificationContent,
  completionSound: 'None',
  background: defaultBackground,
  models: noModelPreferences,
  usage: defaultUsage,
  skillsInSlashMenu: true,
  escapeStopsRun: false,
  startInNewWorktree: true,
  startFromRemote: false,
  terminal: defaultTerminal,
  workDisplay: defaultWorkDisplay,
  dithering: true,
  readAloud: defaultReadAloud,
}

export const checkoutDefaults = ({
  startInNewWorktree,
  startFromRemote,
}: Preferences): CheckoutDefaults => ({
  newWorktree: startInNewWorktree,
  fromRemote: startFromRemote,
})

const preferencesKey = 'harness/preferences'
const soundKey = 'harness/completion-sound'
const attentionKey = 'harness/attention-only'

const StoredPreferences = Preferences.mapFields((fields) => ({
  ...Struct.omit(fields, ['attentionOnly']),
  accent: Schema.optionalKey(Accent),
  reduceMotion: Schema.optionalKey(ReduceMotion),
  windowOpacity: Schema.optionalKey(WindowOpacity),
  appearanceRevision: Schema.optionalKey(Schema.String),
}))

const PreferenceChanges = Schema.Struct({
  ...Struct.map(Struct.map(Preferences.fields, Schema.toType), Schema.optionalKey),
  terminal: Schema.optionalKey(
    Schema.Struct(Struct.map(TerminalPreferences.fields, Schema.optionalKey)),
  ),
  usage: Schema.optionalKey(
    Schema.Struct(
      Struct.map(Struct.map(UsagePreferences.fields, Schema.toType), Schema.optionalKey),
    ),
  ),
})

const preferencesStore = Effect.map(KeyValueStore.KeyValueStore, (store) => {
  const preferences = KeyValueStore.toSchemaStore(store, StoredPreferences)
  const themes = themeCompatibility(store)

  const saved = Effect.gen(function* () {
    const base = yield* preferences.get(preferencesKey).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.catchTag('SchemaError', () => Effect.succeed(undefined)),
    )

    const attentionOnly = (yield* store.get(attentionKey)) === 'true'

    return base
      ? yield* themes.restore({ ...base, attentionOnly }, defaultPreferences)
      : { ...defaultPreferences, attentionOnly }
  })

  const read = Effect.gen(function* () {
    const settings = yield* saved

    if (settings.completionSound !== 'Chime') {
      return settings
    }

    const sound = yield* store.get(soundKey)

    return isExtraSound(sound) ? { ...settings, completionSound: sound } : settings
  })

  const save = Effect.fnUntraced(function* ({ usage, ...changes }: typeof PreferenceChanges.Type) {
    if (changes.attentionOnly !== undefined) {
      yield* changes.attentionOnly ? store.set(attentionKey, 'true') : store.remove(attentionKey)

      if (usage === undefined && Struct.keys(changes).length === 1) {
        return
      }
    }

    const previous = yield* saved

    const next = {
      ...previous,
      ...changes,
      terminal: { ...previous.terminal, ...changes.terminal },
      usage: { ...previous.usage, ...usage },
    }

    const extra = isExtraSound(next.completionSound)

    if (extra) {
      yield* store.set(soundKey, next.completionSound)
    }

    yield* themes.save(previous, next, (compatible) =>
      preferences.set(preferencesKey, {
        ...compatible,
        completionSound: extra ? 'Chime' : next.completionSound,
      }),
    )

    if (!extra && (changes.completionSound !== undefined || next.completionSound !== 'Chime')) {
      yield* store.remove(soundKey)
    }
  })

  return { read, save }
})

export const preferenceReader = Effect.map(preferencesStore, (store) =>
  store.read.pipe(Effect.orElseSucceed(() => defaultPreferences)),
)

export const loadPreferences = Effect.flatten(preferenceReader)

export const notificationChanges = (keys: Stream.Stream<string | null>) =>
  keys.pipe(
    Stream.filter(
      (key) => key === preferencesKey || key === soundKey || key === attentionKey || key === null,
    ),
    Stream.mapEffect(() => loadPreferences),
    Stream.map(notificationPreferences),
  )

const appearance = {
  theme: Theme,
  colors: ThemeLibrary,
  accent: Accent,
  windowOpacity: WindowOpacity,
  reduceMotion: ReduceMotion,
  dithering: Schema.Boolean,
}

export const themeSettings = (preferences: Preferences) =>
  Struct.pick(preferences, Struct.keys(appearance))

export const applyTheme = (
  root: HTMLElement,
  {
    theme,
    colors,
    accent,
    reduceMotion,
    windowOpacity,
    dithering,
  }: ReturnType<typeof themeSettings>,
) => {
  root.dataset['theme'] = theme.toLowerCase()

  root.dataset['motion'] = reduceMotion

  root.toggleAttribute('data-native-glass', nativeGlass())

  root.toggleAttribute('data-custom-accent', accent !== 'Theme')

  root.toggleAttribute('data-dither', dithering)

  root.style.setProperty('--window-opacity', windowOpacity + '%')

  applyWindow(root)

  const light = selectedTheme(colors, 'light').light
  const dark = selectedTheme(colors, 'dark').dark
  const variables = themeVariables(light, dark, colors.contrast)

  if (accent !== 'Theme') {
    Object.assign(variables, quickAccentVariables(light, dark, swatches[accent], colors.contrast))
  }

  for (const property of themeProperties) {
    root.style.setProperty(property, variables[property] ?? '')
  }
}

const withPreferencesLock = withStorageLock(preferencesKey)

export class SavePreferences extends Command.Service<SavePreferences>()(
  'settings/SavePreferences',
  {
    args: PreferenceChanges.fields,
    error: Schema.Literal('Unsaved'),
    mode: 'queue',
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      preferencesStore,
      (store) => (changes) =>
        store.save(changes).pipe(
          Effect.mapError(() => 'Unsaved' as const),
          withPreferencesLock,
        ),
    ),
  )
}

const terminalChanges = (
  previous: TerminalPreferences,
  next: TerminalPreferences,
): Partial<TerminalPreferences> =>
  Equal.equals(next, defaultTerminal)
    ? next
    : Struct.pick(
        next,
        Struct.keys(next).filter((key) => previous[key] !== next[key]),
      )

export const savePreferences = (previous: Preferences, next: Preferences) => {
  const changed = Struct.keys(Preferences.fields).filter(
    (key) => !Equal.equals(previous[key], next[key]),
  )

  const usage = Struct.keys(UsagePreferences.fields).filter(
    (key) => !Equal.equals(previous.usage[key], next.usage[key]),
  )

  const { terminal, ...changes }: Partial<Preferences> = Struct.pick(next, changed)

  return SavePreferences.make({
    ...changes,
    ...(terminal && { terminal: terminalChanges(previous.terminal, terminal) }),
    ...(usage.length > 0 && { usage: Struct.pick(next.usage, usage) }),
  })
}

export class ApplyTheme extends Command.Service<ApplyTheme>()('settings/ApplyTheme', {
  args: appearance,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((settings) => Effect.sync(() => applyTheme(document.documentElement, settings))),
  )
}
