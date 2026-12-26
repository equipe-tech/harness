import { Effect, Hash, Option, Schema, Struct } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import type { Preferences } from './preferences.ts'
import { Accent } from './theme-accent.ts'
import { ColorTheme, Palette } from './theme-colors.ts'
import type { ColorRole } from './theme-colors.ts'
import { systemThemes } from './theme-library.ts'
import type { ThemeLibrary } from './theme-library.ts'
import { ReduceMotion, WindowOpacity } from './window-appearance.ts'

const key = 'harness/theme-extensions/v1'
const actionRoles = ['action', 'actionForeground'] as const
const actions = Palette.mapFields(Struct.pick(actionRoles))

const Extension = Schema.Struct({
  name: ColorTheme.fields.name,
  base: Schema.Int,
  light: actions,
  dark: actions,
  appearance: ColorTheme.fields.appearance,
  overrides: ColorTheme.fields.overrides,
})

const choices = Schema.Struct({ light: Schema.String, dark: Schema.String })

const Saved = Schema.Struct({
  accent: Accent,
  reduceMotion: ReduceMotion,
  windowOpacity: WindowOpacity,
  custom: Schema.Array(Extension),
  fixed: choices,
  system: Schema.optionalKey(choices),
})

const supported = (role: ColorRole) => role !== 'action' && role !== 'actionForeground'

const compatibleTheme = (theme: ColorTheme): ColorTheme => {
  if (!theme.overrides) {
    return theme
  }

  return {
    ...theme,
    overrides: {
      light: theme.overrides.light.filter(supported),
      dark: theme.overrides.dark.filter(supported),
    },
  }
}

const identity = (theme: ColorTheme) =>
  Hash.hash({
    light: Struct.omit(theme.light, actionRoles),
    dark: Struct.omit(theme.dark, actionRoles),
    overrides: theme.overrides,
  })

const extension = (theme: ColorTheme) => ({
  ...Struct.pick(theme, ['name', 'appearance', 'overrides']),
  base: identity(compatibleTheme(theme)),
  light: Struct.pick(theme.light, actionRoles),
  dark: Struct.pick(theme.dark, actionRoles),
})

const Journal = Schema.Struct({
  committed: Saved,
  pending: Schema.optionalKey(Schema.Struct({ revision: Schema.String, value: Saved })),
})

const snapshot = ({
  colors,
  accent,
  reduceMotion,
  windowOpacity,
}: Preferences): typeof Saved.Type => ({
  accent,
  reduceMotion,
  windowOpacity,
  custom: colors.custom.map(extension),
  fixed: Struct.pick(colors, ['light', 'dark']),
  ...(colors.system && { system: colors.system }),
})

const restoreLibrary = (colors: ThemeLibrary, saved: typeof Saved.Type): ThemeLibrary => {
  const byName = new Map(saved.custom.map((item) => [item.name, item]))
  const sameChoices = colors.light === saved.fixed.light && colors.dark === saved.fixed.dark
  const system = colors.system ?? (sameChoices ? saved.system : undefined)

  const custom = colors.custom.map((theme) => {
    const extra = byName.get(theme.name)

    if (!extra || extra.base !== identity(theme)) {
      return theme
    }

    return {
      ...theme,
      ...Struct.pick(extra, ['overrides', 'appearance']),
      light: { ...theme.light, ...extra.light },
      dark: { ...theme.dark, ...extra.dark },
    }
  })

  return { ...colors, custom, ...(system && { system }) }
}

type Stored = Omit<Preferences, 'accent' | 'reduceMotion' | 'windowOpacity'> &
  Partial<Pick<Preferences, 'accent' | 'reduceMotion' | 'windowOpacity'>> & {
    readonly appearanceRevision?: string
  }

const selectedSnapshot = (
  journal: typeof Journal.Type | undefined,
  revision: string | undefined,
) => {
  const pending = journal?.pending

  return pending && pending.revision === revision ? pending.value : journal?.committed
}

export const themeCompatibility = (store: KeyValueStore.KeyValueStore) => {
  const extensions = KeyValueStore.toSchemaStore(store, Journal)

  const restore = Effect.fnUntraced(function* (
    { appearanceRevision, ...base }: Stored,
    defaults: Preferences,
  ) {
    const journal = yield* extensions.get(key).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    )

    const saved = selectedSnapshot(journal, appearanceRevision)
    const inherited = saved ?? defaults
    const colors = saved ? restoreLibrary(base.colors, saved) : base.colors

    return {
      ...base,
      colors: base.theme === 'System' ? systemThemes(colors) : colors,
      accent: base.accent ?? inherited.accent,
      reduceMotion: base.reduceMotion ?? inherited.reduceMotion,
      windowOpacity: base.windowOpacity ?? inherited.windowOpacity,
    }
  })

  const save = <E>(
    before: Preferences,
    next: Preferences,
    write: (compatible: Stored) => Effect.Effect<void, E>,
  ) =>
    Effect.gen(function* () {
      const colors = { ...next.colors, custom: next.colors.custom.map(compatibleTheme) }

      if (
        before.colors === next.colors &&
        before.accent === next.accent &&
        before.reduceMotion === next.reduceMotion &&
        before.windowOpacity === next.windowOpacity
      ) {
        return yield* write({ ...next, colors })
      }

      const revision = crypto.randomUUID()
      const value = snapshot(next)

      yield* extensions.set(key, { committed: snapshot(before), pending: { revision, value } })

      yield* write({ ...next, colors, appearanceRevision: revision })

      yield* extensions.set(key, { committed: value }).pipe(Effect.ignore)
    })

  return { restore, save }
}
