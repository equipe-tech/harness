import { Schema, SchemaGetter, Struct } from 'effect'

import { builtInThemes, ColorTheme } from './theme-colors.ts'
import type { ColorMode } from './theme-colors.ts'

export const contrastRange = { label: 'Contrast', min: 75, max: 125, unit: '%' }

const themeNames = (themes: ReadonlyArray<ColorTheme>) =>
  new Set(themes.map(({ name }) => name.toLowerCase()))

const selections = { light: ColorTheme.fields.name, dark: ColorTheme.fields.name }

const Library = Schema.Struct({
  ...selections,
  system: Schema.optionalKey(Schema.Struct(selections)),
  contrast: Schema.Int.check(
    Schema.isBetween({ minimum: contrastRange.min, maximum: contrastRange.max }),
  ),
  custom: Schema.Array(ColorTheme).check(
    Schema.makeFilter((custom) => themeNames(custom).size === custom.length),
  ),
})

export type ThemeLibrary = typeof Library.Type

const standard = builtInThemes[0]
const reserved = themeNames(builtInThemes)

export const defaultThemes: ThemeLibrary = {
  light: standard.name,
  dark: standard.name,
  contrast: 100,
  custom: [],
}

export const selectedTheme = (library: ThemeLibrary, mode: ColorMode) => {
  const matches = ({ name, appearance }: ColorTheme) =>
    name === library[mode] && (!appearance || appearance === mode)

  return builtInThemes.find(matches) ?? library.custom.find(matches) ?? standard
}

export const fixedTheme = (library: ThemeLibrary, mode: ColorMode, name: string): ThemeLibrary => ({
  ...library,
  system: library.system ?? Struct.pick(library, ['light', 'dark']),
  [mode]: name,
})

export const systemThemes = (library: ThemeLibrary): ThemeLibrary => ({
  ...Struct.omit(library, ['system']),
  ...library.system,
})

const remapSystem = (library: ThemeLibrary, replace: (name: string) => string) =>
  library.system
    ? { system: { light: replace(library.system.light), dark: replace(library.system.dark) } }
    : {}

export const availableName = (library: ThemeLibrary, name: string) => {
  const taken = themeNames([...builtInThemes, ...library.custom])
  let candidate = name

  for (let index = 1; taken.has(candidate.toLowerCase()); index += 1) {
    const suffix = index === 1 ? ' copy' : ` copy ${index}`

    candidate = name.slice(0, 48 - suffix.length).trimEnd() + suffix
  }

  return candidate
}

const resolvePresetNames = (library: ThemeLibrary) => {
  const renamed = new Map<string, string>()

  const custom = library.custom.map((theme) => {
    if (!reserved.has(theme.name.toLowerCase())) {
      return theme
    }

    const name = availableName(library, theme.name)

    renamed.set(theme.name, name)

    return { ...theme, name }
  })

  return {
    ...library,
    ...remapSystem(library, (name) => renamed.get(name) ?? name),
    light: renamed.get(library.light) ?? library.light,
    dark: renamed.get(library.dark) ?? library.dark,
    custom,
  }
}

export const ThemeLibrary = Library.pipe(
  Schema.decode({
    decode: SchemaGetter.transform(resolvePresetNames),
    encode: SchemaGetter.passthrough(),
  }),
)

export const saveTheme = (
  library: ThemeLibrary,
  mode: ColorMode,
  original: string | null,
  theme: ColorTheme,
): ThemeLibrary => ({
  ...library,
  ...remapSystem(library, (name) => (name === original ? theme.name : name)),
  light: mode === 'light' || library.light === original ? theme.name : library.light,
  dark: mode === 'dark' || library.dark === original ? theme.name : library.dark,
  custom:
    original === null
      ? [...library.custom, theme]
      : library.custom.map((entry) => (entry.name === original ? theme : entry)),
})

export const removeTheme = (library: ThemeLibrary, name: string): ThemeLibrary => ({
  ...library,
  ...remapSystem(library, (previous) => (previous === name ? standard.name : previous)),
  light: library.light === name ? standard.name : library.light,
  dark: library.dark === name ? standard.name : library.dark,
  custom: library.custom.filter((theme) => theme.name !== name),
})
