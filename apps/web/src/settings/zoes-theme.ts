import { Option, Result, Schema, SchemaIssue, Struct } from 'effect'

import { byte, mix, strongestInk } from './rgb-color.ts'
import { accentPalette } from './theme-accent.ts'
import { builtInThemes, ColorMode, ColorTheme } from './theme-colors.ts'
import type { ColorRole, Palette } from './theme-colors.ts'

const roles = {
  text: 'text',
  sidebarText: 'text',
  textMuted: 'text.2',
  sidebarMuted: 'text.2',
  textFaint: 'text.3',
  placeholder: 'text.4',
  sidebar: 'sidebar',
  surface: 'surface',
  surfaceRaised: 'surface.raised',
  overlay: 'popover',
  subtle: 'surface.sunken',
  input: 'composer.surface',
  secondary: 'fill.3',
  hover: 'fill.1',
  sidebarHover: 'fill.1',
  selection: 'selection',
  sidebarSelection: 'fill.3',
  focus: 'accent.ring',
  messageSurface: 'chat.bubble',
  messageForeground: 'text.body',
  codeBackground: 'well',
  codeForeground: 'text',
  border: 'separator',
  warning: 'waiting',
  success: 'success',
  running: 'working',
  error: 'failed',
  merged: 'merged',
  keyword: 'syntax.keyword',
  entity: 'syntax.function',
  string: 'syntax.string',
  comment: 'syntax.comment',
} as const satisfies Partial<Record<ColorRole, string>>

const Color = Schema.String.check(Schema.isPattern(/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/iu))

const keys = [
  ...Object.values(roles),
  'window',
  'window.solid',
  'canvas',
  'page',
  'text.on',
] as const

export const ZoesTheme = Schema.Struct({
  name: Schema.Trim.pipe(Schema.decodeTo(ColorTheme.fields.name)),
  appearance: ColorMode,
  version: Schema.optionalKey(Schema.Never),
  light: Schema.optionalKey(Schema.Never),
  dark: Schema.optionalKey(Schema.Never),
  accent: Schema.optionalKey(Schema.NullOr(Color)),
  colors: Schema.optionalKey(
    Schema.NullOr(Schema.Struct(Struct.Record(keys, Schema.optionalKey(Color)))),
  ),
})

const readJson = Schema.decodeOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

const decode = Schema.decodeUnknownResult(ZoesTheme)
const formatter = SchemaIssue.makeFormatterStandardSchemaV1()

const invalidField = (text: string) => {
  const json = Option.getOrNull(readJson(text))

  if (json === null || !('appearance' in json) || 'version' in json || 'light' in json) {
    return undefined
  }

  const file = decode(json)
  const issue = Result.isFailure(file) ? formatter(file.failure.issue).issues[0] : undefined

  return issue?.path?.join('.')
}

export const themeFileError = (text: string) => {
  const path = invalidField(text)

  if (path === 'appearance') {
    return 'Set appearance to “light” or “dark”.'
  }

  if (path === 'accent' || path?.startsWith('colors.')) {
    return `Use #RRGGBB or #RRGGBBAA for ${path}.`
  }

  if (path === 'name') {
    return 'Enter a theme name of 1 to 48 characters.'
  }

  return 'Check the JSON format and color values.'
}

const over = (color: string, base: string) =>
  color.length === 9 ? mix(base, color, byte(color, 7) / 255) : color

const graphite = (mode: ColorMode) => {
  const name = mode === 'dark' ? 'Graphite Dark' : 'Graphite Light'

  return (builtInThemes.find((theme) => theme.name === name) ?? builtInThemes[0])[mode]
}

const canvasColor = (colors: NonNullable<typeof ZoesTheme.Type.colors>, fallback: string) => {
  const window = (colors.window ?? colors['window.solid'] ?? fallback).slice(0, 7)

  return over(colors.canvas ?? colors.page ?? window, window)
}

export const importZoes = (file: typeof ZoesTheme.Type) => {
  const { name, appearance } = file
  const colors = file.colors ?? {}
  const fallback = graphite(appearance)
  const canvas = canvasColor(colors, fallback.canvas)
  const mapped: Partial<Record<ColorRole, string>> = {}

  for (const role of Struct.keys(roles)) {
    const value = colors[roles[role]]

    if (value) {
      mapped[role] = over(value, canvas)
    }
  }

  const text = mapped.text ?? fallback.text

  const palette: Palette = {
    ...fallback,
    canvas,
    ...mapped,
    accent: text,
    accentForeground: colors['text.on'] ? over(colors['text.on'], text) : strongestInk(text),
  }

  const applied = file.accent ? accentPalette(palette, file.accent.slice(0, 7)) : palette
  const variant = { ...applied, action: applied.accent, actionForeground: applied.accentForeground }

  return {
    theme: { ...builtInThemes[0], name, appearance, [appearance]: variant },
    singleMode: appearance,
  }
}
