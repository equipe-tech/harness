import { Effect, Equal, Option, Schema, Stream, Struct } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Command } from 'effect/ui'

import { Background, defaultBackground } from './background.ts'
import { ModelPreferences, noModelPreferences } from './model-preferences.ts'
import { themeProperties, themeVariables } from './theme-colors.ts'
import { defaultThemes, selectedTheme, ThemeLibrary } from './theme-library.ts'
import { defaultUsage, UsagePreferences } from './usage-preferences.ts'

export const Theme = Schema.Literals(['System', 'Light', 'Dark'])

export type Theme = typeof Theme.Type

export const ChatWidth = Schema.Literals(['Default', 'Wide'])

const defaultChatWidth = 'Default'

export const NotificationContent = Schema.Literals(['Private', 'Names', 'Preview'])

export type NotificationContent = typeof NotificationContent.Type

const defaultNotificationContent = 'Private'

export const CompletionSound = Schema.Literals(['None', 'Chime', 'Ping'])

export type CompletionSound = typeof CompletionSound.Type

export const WorkDisplay = Schema.Literals(['Summary', 'Recent', 'Full', 'Zen'])

export type WorkDisplay = typeof WorkDisplay.Type

const defaultWorkDisplay = 'Summary'

export const Preferences = Schema.Struct({
  theme: Theme,
  colors: ThemeLibrary.pipe(
    Schema.catchDecoding(() => Effect.succeed(Option.some(defaultThemes))),
    Schema.withDecodingDefaultKey(Effect.succeed(defaultThemes)),
  ),
  chatWidth: ChatWidth.pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultChatWidth))),
  inAppNotifications: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  systemNotifications: Schema.Boolean,
  notificationContent: NotificationContent.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(defaultNotificationContent)),
  ),
  completionSound: CompletionSound,
  background: Background.pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultBackground))),
  usage: UsagePreferences.pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultUsage))),
  models: ModelPreferences.pipe(Schema.withDecodingDefaultKey(Effect.succeed(noModelPreferences))),
  skillsInSlashMenu: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  escapeStopsRun: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  workDisplay: WorkDisplay.pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultWorkDisplay))),
})

export type Preferences = typeof Preferences.Type

export const NotificationPreferences = Preferences.mapFields(
  Struct.pick([
    'inAppNotifications',
    'systemNotifications',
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
  colors: defaultThemes,
  chatWidth: defaultChatWidth,
  inAppNotifications: false,
  systemNotifications: false,
  notificationContent: defaultNotificationContent,
  completionSound: 'None',
  background: defaultBackground,
  models: noModelPreferences,
  usage: defaultUsage,
  skillsInSlashMenu: true,
  escapeStopsRun: false,
  workDisplay: defaultWorkDisplay,
}

const preferencesKey = 'harness/preferences'

const preferencesStore = Effect.map(KeyValueStore.KeyValueStore, (store) =>
  KeyValueStore.toSchemaStore(store, Preferences),
)

const readPreferences = (store: KeyValueStore.SchemaStore<typeof Preferences>) =>
  store.get(preferencesKey).pipe(
    Effect.map(Option.getOrElse(() => defaultPreferences)),
    Effect.catchTag('SchemaError', () => Effect.succeed(defaultPreferences)),
  )

export const preferenceReader = Effect.map(preferencesStore, (store) =>
  readPreferences(store).pipe(Effect.orElseSucceed(() => defaultPreferences)),
)

export const loadPreferences = Effect.flatten(preferenceReader)

export const notificationChanges = (keys: Stream.Stream<string | null>) =>
  keys.pipe(
    Stream.filter((key) => key === preferencesKey || key === null),
    Stream.mapEffect(() => loadPreferences),
    Stream.map(notificationPreferences),
  )

const appearance = { theme: Theme, colors: ThemeLibrary }

export const applyTheme = (
  root: HTMLElement,
  { theme, colors }: Pick<Preferences, 'theme' | 'colors'>,
) => {
  root.dataset['theme'] = theme.toLowerCase()

  const variables = themeVariables(
    selectedTheme(colors, 'light').light,
    selectedTheme(colors, 'dark').dark,
    colors.contrast,
  )

  for (const property of themeProperties) {
    root.style.setProperty(property, variables[property] ?? '')
  }
}

const withPreferencesLock = (write: Effect.Effect<void, 'Unsaved'>) =>
  typeof navigator === 'undefined' || !navigator.locks
    ? write
    : Effect.tryPromise({
        try: (signal) =>
          navigator.locks.request(preferencesKey, { signal }, () =>
            Effect.runPromiseExit(write, { signal }),
          ),
        catch: () => 'Unsaved' as const,
      }).pipe(Effect.flatten)

export class SavePreferences extends Command.Service<SavePreferences>()(
  'settings/SavePreferences',
  {
    args: Struct.map(Struct.map(Preferences.fields, Schema.toType), Schema.optionalKey),
    error: Schema.Literal('Unsaved'),
    mode: 'queue',
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      preferencesStore,
      (store) => (changes) =>
        readPreferences(store).pipe(
          Effect.flatMap((saved) => store.set(preferencesKey, { ...saved, ...changes })),
          Effect.mapError(() => 'Unsaved' as const),
          withPreferencesLock,
        ),
    ),
  )
}

export const savePreferences = (previous: Preferences, next: Preferences) => {
  const changed = Struct.keys(Preferences.fields).filter(
    (key) => !Equal.equals(previous[key], next[key]),
  )

  return SavePreferences.make(Struct.pick(next, changed))
}

export class ApplyTheme extends Command.Service<ApplyTheme>()('settings/ApplyTheme', {
  args: appearance,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((settings) => Effect.sync(() => applyTheme(document.documentElement, settings))),
  )
}
