import { Record, Schema, SchemaGetter, Struct } from 'effect'
import { Hex } from 'effect/encoding'

import { byte, contrastRatio, luminance, mix, readable, strongestInk } from './rgb-color.ts'
import { actionColors } from './theme-accent.ts'
import { singlePresets, themePresets } from './theme-presets.ts'
import type { PresetColors } from './theme-presets.ts'

export const ColorMode = Schema.Literals(['light', 'dark'])

export type ColorMode = typeof ColorMode.Type

export const ColorRole = Schema.Literals([
  'canvas',
  'sidebar',
  'sidebarText',
  'sidebarMuted',
  'sidebarHover',
  'sidebarSelection',
  'surface',
  'surfaceRaised',
  'overlay',
  'subtle',
  'text',
  'textMuted',
  'textFaint',
  'border',
  'input',
  'placeholder',
  'focus',
  'accent',
  'accentForeground',
  'action',
  'actionForeground',
  'secondary',
  'hover',
  'selection',
  'messageSurface',
  'messageForeground',
  'codeBackground',
  'codeForeground',
  'running',
  'warning',
  'success',
  'error',
  'progress',
  'merged',
  'comment',
  'constant',
  'entity',
  'tag',
  'keyword',
  'string',
  'variable',
  'invalid',
  'regexp',
  'bracket',
])

export type ColorRole = typeof ColorRole.Type

const HexColor = Schema.String.check(Schema.isPattern(/^#[0-9a-f]{6}$/i))

export const Palette = Schema.Struct(Struct.Record(ColorRole.literals, HexColor))

export type Palette = typeof Palette.Type

const StoredPalette = Schema.Struct({
  ...Palette.fields,
  action: Schema.optionalKey(HexColor),
  actionForeground: Schema.optionalKey(HexColor),
}).pipe(
  Schema.decodeTo(Palette, {
    decode: SchemaGetter.transform((colors) => ({ ...colors, ...actionColors(colors) })),
    encode: SchemaGetter.passthrough(),
  }),
)

const Overrides = Schema.UniqueArray(
  ColorRole.check(Schema.makeFilter((role) => role !== 'canvas' && role !== 'accent')),
)

export const ColorTheme = Schema.Struct({
  name: Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(48)),
  light: StoredPalette,
  dark: StoredPalette,
  appearance: Schema.optionalKey(ColorMode),
  overrides: Schema.optionalKey(Schema.Struct({ light: Overrides, dark: Overrides })),
})

export type ColorTheme = typeof ColorTheme.Type

const harnessColors: Record<ColorRole, readonly [light: string, dark: string]> = {
  canvas: ['#f4f4f4', '#111111'],
  sidebar: ['#eaeaea', '#0a0a0a'],
  sidebarText: ['#121212', '#eeeeee'],
  sidebarMuted: ['#656565', '#a4a4a4'],
  sidebarHover: ['#e1e1e1', '#161616'],
  sidebarSelection: ['#fcfcfc', '#1d1d1d'],
  surface: ['#efefef', '#171717'],
  surfaceRaised: ['#fcfcfc', '#222222'],
  overlay: ['#fcfcfc', '#0a0a0a'],
  subtle: ['#e3e3e3', '#181818'],
  text: ['#121212', '#eeeeee'],
  textMuted: ['#656565', '#a4a4a4'],
  textFaint: ['#8a8a8a', '#929292'],
  border: ['#e5e5e5', '#1d1d1d'],
  input: ['#eaeaea', '#222222'],
  placeholder: ['#656565', '#929292'],
  focus: ['#686868', '#a4a4a4'],
  accent: ['#1e1e1e', '#e8e8e8'],
  accentForeground: ['#ffffff', '#1e1e1e'],
  action: ['#1e1e1e', '#e8e8e8'],
  actionForeground: ['#ffffff', '#1e1e1e'],
  secondary: ['#fcfcfc', '#1d1d1d'],
  hover: ['#eaeaea', '#1d1d1d'],
  selection: ['#e5e5e5', '#242424'],
  messageSurface: ['#fcfcfc', '#1d1d1d'],
  messageForeground: ['#121212', '#eeeeee'],
  codeBackground: ['#efefef', '#171717'],
  codeForeground: ['#24292e', '#e1e4e8'],
  running: ['#04869c', '#3db6cf'],
  warning: ['#bb6e00', '#e7a13c'],
  success: ['#33903c', '#43a84c'],
  error: ['#e02c10', '#f4514f'],
  progress: ['#3268d8', '#6e9bff'],
  merged: ['#7d40c8', '#a97cf0'],
  comment: ['#6a737d', '#6a737d'],
  constant: ['#005cc5', '#79b8ff'],
  entity: ['#6f42c1', '#b392f0'],
  tag: ['#22863a', '#85e89d'],
  keyword: ['#d73a49', '#f97583'],
  string: ['#032f62', '#9ecbff'],
  variable: ['#e36209', '#ffab70'],
  invalid: ['#b31d28', '#fdaeb7'],
  regexp: ['#032f62', '#dbedff'],
  bracket: ['#24292e', '#d1d5da'],
}

const harness = ColorTheme.make({
  name: 'Harness',
  light: Record.map(harnessColors, ([light]) => light),
  dark: Record.map(harnessColors, ([, dark]) => dark),
})

export const hasLowContrast = (palette: Palette) =>
  contrastRatio(palette.text, palette.canvas) < 4.5 ||
  contrastRatio(palette.text, palette.surface) < 4.5 ||
  contrastRatio(palette.sidebarText, palette.sidebar) < 4.5 ||
  contrastRatio(palette.accentForeground, palette.accent) < 4.5 ||
  contrastRatio(palette.actionForeground, palette.action) < 4.5 ||
  contrastRatio(palette.messageForeground, palette.messageSurface) < 4.5 ||
  contrastRatio(palette.codeForeground, palette.codeBackground) < 4.5

const paletteBorder = (mode: ColorMode, canvas: string, text: string) =>
  mix(canvas, text, mode === 'light' ? 0.065 : 0.05)

export const generatePalette = (mode: ColorMode, base: string, primary: string): Palette => {
  const defaults = harness[mode]
  const ink = strongestInk(base)
  const paper = ink === '#000000' ? '#ffffff' : '#000000'
  const highlight = contrastRatio(primary, base) < 1.5 ? mix(primary, ink, 0.6) : primary

  const tint = (color: string, amount: number) => {
    const surface = mix(base, color, amount)

    return strongestInk(surface) === ink ? surface : mix(base, paper, amount)
  }

  const surface = tint(ink, 0.04)
  const sidebar = tint(highlight, 0.08)
  const input = tint(ink, 0.07)
  const messageSurface = tint(highlight, 0.12)
  const codeBackground = tint(ink, 0.03)
  const text = readable(mix(ink, primary, 0.14), base, 10)
  const muted = (background: string) => readable(mix(background, text, 0.62), background, 6)
  const status = (color: string) => readable(color, base)
  const syntax = (color: string) => readable(mix(color, primary, 0.14), codeBackground)

  return {
    canvas: base,
    sidebar,
    sidebarText: readable(text, sidebar),
    sidebarMuted: muted(sidebar),
    sidebarHover: tint(ink, 0.1),
    sidebarSelection: mix(sidebar, ink, 0.095),
    surface,
    surfaceRaised: tint('#ffffff', paper === '#ffffff' ? 0.65 : 0.1),
    overlay: tint('#ffffff', paper === '#ffffff' ? 0.85 : 0.06),
    subtle: tint(ink, 0.08),
    text,
    textMuted: muted(base),
    textFaint: readable(mix(base, text, 0.5), base),
    border: paletteBorder(mode, base, text),
    input,
    placeholder: muted(input),
    focus: readable(primary, base, 3),
    accent: primary,
    accentForeground: strongestInk(primary),
    action: primary,
    actionForeground: strongestInk(primary),
    secondary: tint(ink, 0.06),
    hover: tint(highlight, 0.07),
    selection: tint(highlight, 0.15),
    messageSurface,
    messageForeground: readable(text, messageSurface),
    codeBackground,
    codeForeground: readable(text, codeBackground),
    running: status(defaults.running),
    warning: status(defaults.warning),
    success: status(defaults.success),
    error: status(defaults.error),
    progress: status(defaults.progress),
    merged: status(defaults.merged),
    comment: muted(codeBackground),
    constant: syntax(defaults.constant),
    entity: syntax(defaults.entity),
    tag: syntax(defaults.tag),
    keyword: syntax(defaults.keyword),
    string: syntax(defaults.string),
    variable: syntax(defaults.variable),
    invalid: syntax(defaults.invalid),
    regexp: syntax(defaults.regexp),
    bracket: syntax(text),
  }
}

const presetPalette = (mode: ColorMode, colors: PresetColors): Palette => {
  const { canvas, sidebar, surface, surfaceRaised, text, textMuted, accent, codeBackground } =
    colors

  const light = mode === 'light'
  const ink = strongestInk(accent)
  const contrastInk = ink === '#ffffff' ? ink : mix(canvas, '#000000', 0.3)
  const input = light ? mix(surface, text, 0.045) : surfaceRaised
  const secondary = light ? surfaceRaised : mix(surface, text, 0.055)
  const syntax = (color: string) => readable(color, codeBackground)
  const defaults = harness[mode]

  return {
    ...colors,
    sidebarText: text,
    sidebarMuted: textMuted,
    sidebarHover: mix(sidebar, text, 0.05),
    overlay: surfaceRaised,
    subtle: mix(canvas, text, 0.075),
    textFaint: readable(mix(textMuted, canvas, 0.09), surface),
    border: paletteBorder(mode, canvas, text),
    input,
    placeholder: textMuted,
    focus: readable(accent, surface, 3),
    accentForeground: readable(contrastInk, accent),
    action: accent,
    actionForeground: readable(contrastInk, accent),
    secondary,
    hover: mix(surface, text, 0.05),
    selection: colors.sidebarSelection,
    messageForeground: text,
    codeForeground: text,
    running: readable(defaults.running, sidebar),
    warning: readable(defaults.warning, sidebar),
    success: readable(defaults.success, sidebar),
    error: readable(defaults.error, surface),
    progress: readable(defaults.progress, canvas),
    merged: readable(defaults.merged, canvas),
    comment: textMuted,
    constant: syntax(light ? '#175ca1' : '#93c4f5'),
    tag: colors.string,
    variable: syntax(light ? '#915018' : '#efbd8b'),
    invalid: syntax(defaults.invalid),
    regexp: colors.string,
    bracket: textMuted,
  }
}

export const builtInThemes: readonly [ColorTheme, ...Array<ColorTheme>] = [
  harness,
  ...singlePresets.map(({ name, appearance, canvas, accent, text, keyword, string, entity }) => {
    const generated = generatePalette(appearance, canvas, accent)

    const palette = presetPalette(appearance, {
      ...generated,
      text,
      keyword,
      string,
      entity,
      textMuted: mix(canvas, text, 0.7),
      sidebar: mix(canvas, '#000000', 0.04),
      sidebarSelection: mix(canvas, text, 0.095),
      surfaceRaised: mix(canvas, '#ffffff', 0.1),
    })

    return ColorTheme.make({ ...harness, name, appearance, [appearance]: palette })
  }),
  ...themePresets.map(({ name, colors }) =>
    ColorTheme.make({
      name,
      light: presetPalette(
        'light',
        Record.map(colors, ([light]) => light),
      ),
      dark: presetPalette(
        'dark',
        Record.map(colors, ([, dark]) => dark),
      ),
    }),
  ),
]

const edgeShare = ({ border, canvas, text }: Palette) => {
  const shares = [1, 3, 5].flatMap((offset) => {
    const span = byte(text, offset) - byte(canvas, offset)

    return Math.abs(span) < 32 ? [] : [(byte(border, offset) - byte(canvas, offset)) / span]
  })

  const [share] = shares

  return share !== undefined &&
    share > 0 &&
    share < 0.5 &&
    shares.every((other) => Math.abs(other - share) < 0.02)
    ? share
    : null
}

const modeTokens = (mode: ColorMode, palette: Palette, contrast: number) => {
  const defaults = harness[mode]

  const original = (role: ColorRole, light: string, dark: string, custom = palette[role]) =>
    palette[role] === defaults[role] ? (mode === 'light' ? light : dark) : custom

  const strength = Math.abs(contrast - 100) / 100

  const ink = (color: string, background = palette.canvas) => {
    if (contrast === 100) {
      return color
    }

    const extreme = luminance(color) > luminance(background) ? '#ffffff' : '#000000'

    return mix(color, contrast > 100 ? extreme : background, strength)
  }

  const edge = (color: string) => {
    if (contrast === 100) {
      return color
    }

    const target = contrast > 100 ? strongestInk(palette.canvas) : 'transparent'
    const share = contrast > 100 ? strength * 20 : strength * 100

    return `color-mix(in srgb, ${target} ${share}%, ${color})`
  }

  const syntax = (role: ColorRole) => ink(palette[role], palette.codeBackground)
  const primary = palette.action
  const onPrimary = ink(palette.actionForeground, primary)
  const border = palette.border
  const share = edgeShare(palette)

  const line = (scale: number, opaque: string) =>
    share === null
      ? opaque
      : palette.text + Hex.encode(new Uint8Array([Math.round(Math.min(1, share * scale) * 255)]))

  const error = palette.error

  return {
    '--surface-sheet': palette.canvas,
    '--surface-frame': palette.sidebar,
    '--theme-sidebar-text': ink(palette.sidebarText, palette.sidebar),
    '--theme-sidebar-muted': ink(palette.sidebarMuted, palette.sidebar),
    '--theme-sidebar-hover': original('sidebarHover', 'oklch(0 0 0 / 0.04)', 'oklch(1 0 0 / 0.05)'),
    '--theme-sidebar-selection': palette.sidebarSelection,
    '--surface-tray': palette.surface,
    '--surface-raised': palette.surfaceRaised,
    '--surface-popover': palette.overlay,
    '--surface-muted': palette.subtle,
    '--ink-text': ink(palette.text),
    '--ink-text-muted': ink(palette.textMuted),
    '--ink-text-faint': ink(palette.textFaint),
    '--ink-primary': original('accent', '#121212', '#eeeeee'),
    '--ink-on-primary': ink(original('accentForeground', '#fcfcfc', '#111111'), palette.accent),
    '--edge-default': edge(
      original('border', 'oklch(0 0 0 / 0.06)', 'oklch(1 0 0 / 0.05)', line(1, border)),
    ),
    '--edge-soft': edge(
      original('border', 'oklch(0 0 0 / 0.04)', 'oklch(1 0 0 / 0.04)', line(0.75, `${border}bf`)),
    ),
    '--elevation-2-ring': edge(original('border', '#0000001a', '#ffffff12', line(1.25, border))),
    '--control-field': palette.input,
    '--control-field-ring': edge(
      original('border', '#12121213', 'oklch(0.95 0 0 / 0.07)', line(1.25, border)),
    ),
    '--control-outline': edge(
      original('border', '#12121226', 'oklch(0.95 0 0 / 0.13)', line(2.5, border)),
    ),
    '--control-focus-ring': edge(original('focus', '#1212129e', '#a4a4a4')),
    '--control-placeholder': ink(palette.placeholder, palette.input),
    '--control-primary': primary,
    '--control-primary-hover': original(
      'action',
      '#2e2e2e',
      '#f2f2f2',
      mix(primary, strongestInk(palette.actionForeground), 0.12),
    ),
    '--control-on-primary': onPrimary,
    '--control-secondary': palette.secondary,
    '--control-secondary-hover': original(
      'secondary',
      '#ffffff',
      '#282828',
      mix(palette.secondary, palette.text, 0.06),
    ),
    '--control-badge': original('text', '#12121212', 'oklch(0.95 0 0 / 0.1)', `${palette.text}1a`),
    '--control-link-underline': edge(
      original('text', '#1212124d', 'oklch(0.95 0 0 / 0.3)', `${palette.text}4d`),
    ),
    '--state-hover': original('hover', 'oklch(0 0 0 / 0.04)', 'oklch(1 0 0 / 0.05)'),
    '--state-selected': original('selection', 'oklch(0 0 0 / 0.06)', 'oklch(1 0 0 / 0.08)'),
    '--state-press': original(
      'selection',
      'oklch(0 0 0 / 0.09)',
      'oklch(1 0 0 / 0.12)',
      mix(palette.selection, palette.text, 0.05),
    ),
    '--theme-message-surface': palette.messageSurface,
    '--theme-message-foreground': ink(palette.messageForeground, palette.messageSurface),
    '--theme-code-background': palette.codeBackground,
    '--theme-code-foreground': syntax('codeForeground'),
    '--status-running': palette.running,
    '--status-waiting': palette.warning,
    '--status-ready': palette.success,
    '--status-failed': error,
    '--status-progress': palette.progress,
    '--status-merged': palette.merged,
    '--reference-file': ink(readable(palette.constant, palette.canvas)),
    '--reference-conversation': ink(readable(palette.merged, palette.canvas)),
    '--reference-tool': ink(readable(palette.variable, palette.canvas)),
    '--control-destructive': original('error', 'oklch(0.62 0.2 25)', 'oklch(0.57 0.21 25)'),
    '--control-destructive-bg': original(
      'error',
      'oklch(0.62 0.2 25 / 0.12)',
      'oklch(0.57 0.21 25 / 0.12)',
      `${error}1f`,
    ),
    '--control-destructive-bg-hover': original(
      'error',
      'oklch(0.62 0.2 25 / 0.18)',
      'oklch(0.57 0.21 25 / 0.18)',
      `${error}2e`,
    ),
    '--control-destructive-ink': original('error', 'oklch(0.5 0.2 25)', '#ff8589'),
    '--theme-syntax-comment': syntax('comment'),
    '--theme-syntax-constant': syntax('constant'),
    '--theme-syntax-entity': syntax('entity'),
    '--theme-syntax-tag': syntax('tag'),
    '--theme-syntax-keyword': syntax('keyword'),
    '--theme-syntax-string': syntax('string'),
    '--theme-syntax-variable': syntax('variable'),
    '--theme-syntax-invalid': syntax('invalid'),
    '--theme-syntax-regexp': syntax('regexp'),
    '--theme-syntax-bracket': syntax('bracket'),
  }
}

export const themeProperties = Object.keys(modeTokens('dark', harness.dark, 100))

export const themeVariables = (
  light: Palette,
  dark: Palette,
  contrast = 100,
): Record<string, string> => {
  const day = Record.map(light, (color) => color.toLowerCase())
  const night = Record.map(dark, (color) => color.toLowerCase())

  if (
    contrast === 100 &&
    ColorRole.literals.every(
      (role) => day[role] === harness.light[role] && night[role] === harness.dark[role],
    )
  ) {
    return {}
  }

  const lightTokens = modeTokens('light', day, contrast)
  const darkTokens = modeTokens('dark', night, contrast)

  return Record.map(lightTokens, (value, token) => `light-dark(${value}, ${darkTokens[token]})`)
}
