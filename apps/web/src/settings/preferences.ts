import { Effect, Option, Schema } from 'effect'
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

export const loadPreferences = preferencesStore.pipe(
  Effect.flatMap((store) => store.get(preferencesKey)),
  Effect.map(Option.getOrElse(() => defaultPreferences)),
  Effect.orElseSucceed(() => defaultPreferences),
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

export class SavePreferences extends Command.Service<SavePreferences>()(
  'settings/SavePreferences',
  { args: Preferences.fields, error: Schema.Literal('Unsaved'), mode: 'queue' },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      preferencesStore,
      (store) => (preferences) =>
        store.set(preferencesKey, preferences).pipe(Effect.mapError(() => 'Unsaved' as const)),
    ),
  )
}

export class ApplyTheme extends Command.Service<ApplyTheme>()('settings/ApplyTheme', {
  args: appearance,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((settings) => Effect.sync(() => applyTheme(document.documentElement, settings))),
  )
}
