import { Schema, SchemaGetter } from 'effect'

import { builtInThemes, ColorTheme } from './theme-colors.ts'
import type { ColorMode } from './theme-colors.ts'

export const contrastRange = { label: 'Contrast', min: 75, max: 125, unit: '%' }

const themeNames = (themes: ReadonlyArray<ColorTheme>) =>
  new Set(themes.map(({ name }) => name.toLowerCase()))

const Library = Schema.Struct({
  light: ColorTheme.fields.name,
  dark: ColorTheme.fields.name,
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

export const selectedTheme = (library: ThemeLibrary, mode: ColorMode) =>
  builtInThemes.find(({ name }) => name === library[mode]) ??
  library.custom.find(({ name }) => name === library[mode]) ??
  standard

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
  light: mode === 'light' || library.light === original ? theme.name : library.light,
  dark: mode === 'dark' || library.dark === original ? theme.name : library.dark,
  custom:
    original === null
      ? [...library.custom, theme]
      : library.custom.map((entry) => (entry.name === original ? theme : entry)),
})

export const removeTheme = (library: ThemeLibrary, name: string): ThemeLibrary => ({
  ...library,
  light: library.light === name ? standard.name : library.light,
  dark: library.dark === name ? standard.name : library.dark,
  custom: library.custom.filter((theme) => theme.name !== name),
})
