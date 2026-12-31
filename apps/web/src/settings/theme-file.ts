import { Option, Predicate, Record, Schema } from 'effect'

import { actionColors } from './theme-accent.ts'
import {
  builtInThemes,
  ColorMode,
  ColorRole,
  ColorTheme,
  generatePalette,
  Palette,
} from './theme-colors.ts'
import { importZoes, ZoesTheme } from './zoes-theme.ts'

const T3Colors = Schema.Record(Schema.String, Schema.String)
const Name = Schema.Trim.pipe(Schema.decodeTo(ColorTheme.fields.name))

const Syntax = Schema.Record(
  Schema.String,
  Schema.Struct({ color: Schema.optionalKey(Schema.String) }),
)

const T3 = Schema.Struct({
  version: Schema.Literal(1),
  name: Name,
  appearance: ColorMode,
  colors: T3Colors,
  canvas: Schema.optionalKey(Schema.String),
  accent: Schema.optionalKey(Schema.String),
  syntax: Schema.optionalKey(Schema.Record(Schema.String, Syntax)),
  variants: Schema.optionalKey(Schema.Record(Schema.String, T3Colors)),
})

const VSCode = Schema.Struct({
  name: Schema.optionalKey(Name),
  type: Schema.optionalKey(ColorMode),
  colors: Schema.Record(Schema.String, Schema.Unknown),
  appearance: Schema.optionalKey(Schema.Never),
})

const decodeFile = Schema.decodeOption(
  Schema.fromJsonString(Schema.Union([ColorTheme, T3, ZoesTheme, VSCode])),
)

const encodeFile = Schema.encodeSync(Schema.fromJsonString(ColorTheme, { space: 2 }))
const isHex: (value: string) => boolean = Schema.is(Palette.fields.canvas)

const srgb = (linear: number) => {
  const value = linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055

  return Math.round(255 * Math.max(0, Math.min(1, value)))
}

const oklch =
  /^oklch\(((?:\d*\.)?\d+)(%?)\s+((?:\d*\.)?\d+)\s+(-?(?:\d*\.)?\d+)(?:deg)?(?:\s*\/\s*((?:\d*\.)?\d+)(%?))?\)$/iu

const parseOklch = (value: string) => {
  const match = oklch.exec(value)

  if (!match) {
    return null
  }

  const lightness = Number(match[1]) / (match[2] ? 100 : 1)
  const chroma = Number(match[3])
  const angle = ((Number(match[4]) % 360) * Math.PI) / 180
  const alpha = Number(match[5] ?? 1) / (match[6] ? 100 : 1)

  if (lightness > 1 || chroma > 1 || !Number.isFinite(angle) || alpha > 1) {
    return null
  }

  const a = chroma * Math.cos(angle)
  const b = chroma * Math.sin(angle)
  const l = (lightness + 0.39633778 * a + 0.21580376 * b) ** 3
  const m = (lightness - 0.10556135 * a - 0.06385417 * b) ** 3
  const s = (lightness - 0.08948418 * a - 1.29148555 * b) ** 3

  return [
    srgb(4.07674166 * l - 3.30771159 * m + 0.23096993 * s),
    srgb(-1.268438 * l + 2.6097574 * m - 0.3413194 * s),
    srgb(-0.00419609 * l - 0.70341861 * m + 1.7076147 * s),
    255 * alpha,
  ]
}

const parseColor = (value: unknown, background: string) => {
  if (typeof value !== 'string') {
    return null
  }

  const input = value.trim()

  if (isHex(input)) {
    return input
  }

  const bytes = /^#(?:[\da-f]{3,4}|[\da-f]{8})$/iu.test(input)
    ? Uint8Array.fromHex(
        input.length < 6 ? input.slice(1).replaceAll(/./gu, '$&$&') : input.slice(1),
      )
    : parseOklch(input)

  if (!bytes) {
    return null
  }

  const opacity = (bytes[3] ?? 255) / 255

  const rgb = Uint8Array.fromHex(background.slice(1)).map((channel, index) =>
    Math.round(channel * (1 - opacity) + (bytes[index] ?? 0) * opacity),
  )

  return `#${rgb.toHex()}`
}

const t3Keys: Partial<Record<ColorRole, string>> = {
  sidebarText: 'sidebarForeground',
  sidebarMuted: 'sidebarMutedForeground',
  sidebarHover: 'sidebarRowHover',
  sidebarSelection: 'sidebarRowSelected',
  overlay: 'surfaceOverlay',
  subtle: 'muted',
  textFaint: 'iconMuted',
  hover: 'toolbarControlHover',
  selection: 'accentSurface',
  action: 'messageAction',
  actionForeground: 'messageActionForeground',
}

const syntaxKeys: Partial<Record<ColorRole, string>> = {
  codeForeground: 'foreground',
  comment: 'comment',
  constant: 'constant',
  entity: 'function',
  tag: 'tag',
  keyword: 'keyword',
  string: 'string',
  variable: 'variable',
  regexp: 'string.regex',
  bracket: 'punctuation.bracket',
}

type Overrides = Partial<Record<ColorRole, unknown>>

const vsCodeColors = (colors: typeof VSCode.Type.colors): Overrides => ({
  canvas: colors['editor.background'],
  text: colors['editor.foreground'] ?? colors.foreground,
  textMuted: colors.descriptionForeground,
  textFaint: colors.disabledForeground,
  sidebar: colors['sideBar.background'],
  sidebarText: colors['sideBar.foreground'],
  sidebarHover: colors['list.hoverBackground'],
  sidebarSelection: colors['list.activeSelectionBackground'],
  surface: colors['panel.background'],
  surfaceRaised: colors['editorWidget.background'],
  overlay: colors['menu.background'],
  border: colors['panel.border'] ?? colors['sideBar.border'] ?? colors.contrastBorder,
  input: colors['input.background'],
  placeholder: colors['input.placeholderForeground'],
  focus: colors.focusBorder,
  accent: colors['button.background'] ?? colors.focusBorder ?? colors['textLink.foreground'],
  accentForeground: colors['button.foreground'],
  secondary: colors['button.secondaryBackground'],
  hover: colors['list.hoverBackground'],
  selection: colors['editor.selectionBackground'],
  codeBackground: colors['textCodeBlock.background'] ?? colors['editor.background'],
  codeForeground: colors['editor.foreground'],
  warning: colors['editorWarning.foreground'],
  success: colors['gitDecoration.addedResourceForeground'],
  error: colors['editorError.foreground'] ?? colors.errorForeground,
  progress: colors['progressBar.background'],
})

const colorBase = (
  role: ColorRole,
  canvas: string,
  colors: Partial<Palette>,
  fallback: Palette,
) => {
  if (role === 'accentForeground') {
    return colors.accent ?? fallback.accent
  }

  if (role === 'actionForeground') {
    return colors.action ?? colors.accent ?? fallback.accent
  }

  return canvas
}

const importPalette = (mode: ColorMode, fallback: Palette, colors: Overrides): Palette | null => {
  const canvas = parseColor(colors.canvas ?? fallback.canvas, fallback.canvas)

  if (!canvas) {
    return null
  }

  const overrides: Partial<Record<ColorRole, string>> = {}

  for (const role of ColorRole.literals) {
    const value = colors[role]

    if (Predicate.isNullish(value)) {
      continue
    }

    const color =
      role === 'canvas' ? canvas : parseColor(value, colorBase(role, canvas, overrides, fallback))

    if (!color) {
      return null
    }

    overrides[role] = color
  }

  if (Object.keys(overrides).length === 0) {
    return null
  }

  const generated = generatePalette(mode, canvas, overrides.accent ?? fallback.accent)

  return {
    ...generated,
    ...overrides,
    ...actionColors({
      accent: generated.accent,
      accentForeground: generated.accentForeground,
      ...overrides,
    }),
  }
}

const t3Colors = (file: typeof T3.Type, mode: ColorMode) =>
  mode === file.appearance ? file.colors : file.variants?.[mode]

const t3Palette = (file: typeof T3.Type, mode: ColorMode, fallback: Palette) => {
  const colors = t3Colors(file, mode)

  if (!colors) {
    return fallback
  }

  const syntax = file.syntax?.[mode]

  const overrides = Record.map(Palette.fields, (_, role) => {
    const token = syntaxKeys[role]
    const color = token === undefined ? undefined : syntax?.[token]?.color

    return color ?? colors[t3Keys[role] ?? role] ?? colors[role]
  })

  if (mode === file.appearance) {
    overrides.canvas ??= file.canvas
    overrides.accent ??= file.accent
  }

  return importPalette(mode, fallback, overrides)
}

const inferMode = (background: unknown): ColorMode => {
  const canvas = parseColor(background, '#000000') ?? '#000000'
  const [red = 0, green = 0, blue = 0] = Uint8Array.fromHex(canvas.slice(1))

  return 0.299 * red + 0.587 * green + 0.114 * blue >= 128 ? 'light' : 'dark'
}

type ImportedTheme = { readonly theme: ColorTheme; readonly singleMode: ColorMode | null }

const importVSCode = (file: typeof VSCode.Type, defaults: ColorTheme): ImportedTheme | null => {
  const colors = vsCodeColors(file.colors)
  const mode = file.type ?? inferMode(colors.canvas)
  const palette = importPalette(mode, defaults[mode], colors)

  return palette
    ? {
        theme: { ...defaults, name: file.name ?? 'Imported', appearance: mode, [mode]: palette },
        singleMode: mode,
      }
    : null
}

const actionOverrides = (colors: typeof T3.Type.colors | undefined) =>
  (['action', 'actionForeground'] as const).filter(
    (role) => colors?.[t3Keys[role] ?? role] !== undefined || colors?.[role] !== undefined,
  )

const importT3 = (file: typeof T3.Type, defaults: ColorTheme): ImportedTheme | null => {
  const opposite = file.appearance === 'dark' ? 'light' : 'dark'

  if (Object.keys(file.variants ?? {}).some((mode) => mode !== opposite)) {
    return null
  }

  const light = t3Palette(file, 'light', defaults.light)
  const dark = t3Palette(file, 'dark', defaults.dark)

  if (!light || !dark) {
    return null
  }

  const singleMode = file.variants?.[opposite] ? null : file.appearance

  const overrides = {
    light: actionOverrides(t3Colors(file, 'light')),
    dark: actionOverrides(t3Colors(file, 'dark')),
  }

  return {
    theme: {
      name: file.name,
      light,
      dark,
      ...(singleMode && { appearance: singleMode }),
      ...(overrides.light.length + overrides.dark.length > 0 && { overrides }),
    },
    singleMode,
  }
}

const independentActions = (palette: Palette): ReadonlyArray<ColorRole> => {
  if (palette.action !== palette.accent) {
    return ['action', 'actionForeground']
  }

  return palette.actionForeground === palette.accentForeground ? [] : ['actionForeground']
}

const nativeTheme = (theme: ColorTheme) => {
  if (theme.overrides) {
    return theme
  }

  const light = independentActions(theme.light)
  const dark = independentActions(theme.dark)

  return light.length + dark.length > 0 ? { ...theme, overrides: { light, dark } } : theme
}

export const parseThemeFile = (text: string): ImportedTheme | null => {
  const file = Option.getOrNull(decodeFile(text))

  if (!file) {
    return null
  }

  if ('light' in file && file.light !== undefined) {
    return { theme: nativeTheme(file), singleMode: file.appearance ?? null }
  }

  const defaults = builtInThemes[0]

  if ('version' in file && file.version === 1) {
    return importT3(file, defaults)
  }

  return file.appearance === undefined ? importVSCode(file, defaults) : importZoes(file)
}

export const serializeThemeFile = (theme: ColorTheme): string => encodeFile(theme)
