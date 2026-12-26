import { Effect, Hash, Option, Schema, Struct } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import { ColorTheme, Palette } from './theme-colors.ts'
import type { ColorRole } from './theme-colors.ts'
import type { ThemeLibrary } from './theme-library.ts'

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

export const themeCompatibility = (store: KeyValueStore.KeyValueStore) => {
  const extensions = KeyValueStore.toSchemaStore(store, Schema.Array(Extension))

  const restore = Effect.fnUntraced(function* (colors: ThemeLibrary) {
    if (colors.custom.length === 0) {
      return colors
    }

    const saved = yield* extensions.get(key).pipe(
      Effect.map(Option.getOrElse(() => [])),
      Effect.orElseSucceed(() => []),
    )

    const byName = new Map(saved.map((item) => [item.name, item]))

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

    return { ...colors, custom }
  })

  const save = Effect.fnUntraced(function* (colors: ThemeLibrary) {
    if (colors.custom.length === 0) {
      yield* store.remove(key)

      return colors
    }

    yield* extensions.set(key, colors.custom.map(extension))

    return { ...colors, custom: colors.custom.map(compatibleTheme) }
  })

  return { restore, save }
}
