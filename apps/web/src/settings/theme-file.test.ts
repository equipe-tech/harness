import { expect, test } from 'bun:test'

import { Schema, Struct } from 'effect'

import { ColorTheme, generatePalette } from './theme-colors.ts'
import { parseThemeFile, serializeThemeFile } from './theme-file.ts'

const native = {
  name: 'Night & Day',
  light: { ...generatePalette('light', '#ffeecc', '#b13400'), keyword: '#880000' },
  dark: { ...generatePalette('dark', '#112233', '#22ddff'), messageSurface: '#ABCDEF' },
}

test('round-trips both native palettes without exporting additional settings', () => {
  const withExtras = { ...native, css: '@import "remote";', dark: { ...native.dark, fontSize: 32 } }
  const text = serializeThemeFile(withExtras)

  expect(Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(text)).toEqual(native)
  expect(parseThemeFile(text)).toEqual({ theme: native, singleMode: null })
  expect(parseThemeFile(JSON.stringify(withExtras))?.theme).toEqual(native)
})

test('imports T3 v1 overrides and the opposite variant without carrying CSS or fonts', () => {
  const theme = parseThemeFile(
    JSON.stringify({
      version: 1,
      name: '  Lagoon  ',
      appearance: 'dark',
      colors: {
        canvas: '#012345',
        sidebarForeground: '#aaaaaa',
        sidebarRowSelected: '#123123',
        surfaceOverlay: '#456456',
        accent: 'oklch(0.627955 0.257683 29.234)',
        border: 'oklch(1 0 0 / 0.5)',
      },
      variants: { light: { canvas: '#fff', accent: '#135790', text: 'oklch(50% 0 0)' } },
      css: 'body { background: url(https://example.org); }',
      syntax: { dark: { keyword: { color: '#00abcd', font_weight: 700 } } },
    }),
  )?.theme

  expect(theme).toMatchObject({
    name: 'Lagoon',
    dark: {
      canvas: '#012345',
      sidebarText: '#aaaaaa',
      keyword: '#00abcd',
      sidebarSelection: '#123123',
      overlay: '#456456',
      accent: '#ff0000',
      border: '#8091a2',
    },
    light: { canvas: '#ffffff', accent: '#135790', text: '#636363' },
  })

  expect(Schema.is(ColorTheme)(theme)).toBe(true)
  expect(theme).not.toHaveProperty('css')
  expect(theme).not.toHaveProperty('syntax')
})

test('maps VS Code colors to the inferred light mode and composites selection on the editor', () => {
  const theme = parseThemeFile(
    JSON.stringify({
      name: 'Snow',
      include: 'https://example.org/base.json',
      colors: {
        'editor.background': '#ffffff',
        'editor.foreground': '#112233',
        'editor.selectionBackground': '#0000ff80',
        'sideBar.background': '#abc',
        'button.background': '#007abc',
        'symbolIcon.constantForeground': ['#ff0000', '#0000ff'],
        focusBorder: '#abc123',
      },
    }),
  )

  expect(theme?.singleMode).toBe('light')
  expect(theme?.theme.appearance).toBe('light')
  expect(theme && parseThemeFile(serializeThemeFile(theme.theme))?.singleMode).toBe('light')

  expect(theme?.theme.light).toMatchObject({
    canvas: '#ffffff',
    text: '#112233',
    codeForeground: '#112233',
    selection: '#7f7fff',
    sidebar: '#aabbcc',
    accent: '#007abc',
    focus: '#abc123',
  })

  expect(theme?.theme).not.toHaveProperty('include')
})

test('honors an explicit VS Code mode over inferred brightness', () => {
  const theme = parseThemeFile('{"type":"light","colors":{"editor.background":"#112233"}}')

  expect(theme?.theme.light.canvas).toBe('#112233')
  expect(theme?.theme.dark.canvas).not.toBe('#112233')
})

test('maps Zoes glass colors over the window and gives the accent priority over theme roles', () => {
  const imported = parseThemeFile(
    JSON.stringify({
      name: ' Tide ',
      appearance: 'dark',
      accent: '#ffb22440',
      colors: {
        window: '#102030d9',
        canvas: '#00000000',
        surface: '#ffffff80',
        'text.2': '#aaccee',
        'accent.ring': '#000000',
        'syntax.function': '#dd88ff',
        'chat.bubble': '#002244',
        unknown: 'url(external)',
      },
    }),
  )

  expect(imported).toMatchObject({
    singleMode: 'dark',
    theme: {
      name: 'Tide',
      dark: {
        canvas: '#102030',
        surface: '#889098',
        textMuted: '#aaccee',
        accent: '#ffb224',
        accentForeground: '#000000',
        focus: '#ffb224',
        entity: '#dd88ff',
        messageSurface: '#002244',
      },
    },
  })
})

test('keeps a single-appearance theme in its original mode through export and reimport', () => {
  const imported = parseThemeFile('{"name":"Fog","appearance":"light","colors":{"text":"#121314"}}')

  expect(imported?.theme.light.accent).toBe('#121314')
  expect(imported && parseThemeFile(serializeThemeFile(imported.theme))).toEqual(imported)
})

const t3 = { version: 1, name: 'Ink', appearance: 'light', colors: { canvas: '#fff' } }

test.each([
  ['broken JSON', '{'],
  ['an invalid Zoes accent', '{"name":"A","appearance":"dark","accent":"#fff"}'],
  ['an invalid Zoes surface', '{"name":"A","appearance":"dark","colors":{"surface":"var(--bg)"}}'],
  ['a CSS variable', JSON.stringify({ ...native, dark: { ...native.dark, text: 'var(--text)' } })],
  ['an unknown T3 version', JSON.stringify({ ...t3, version: 2 })],
  ['a duplicate mode', JSON.stringify({ ...t3, variants: { light: t3.colors } })],
  ['invalid OKLCH', JSON.stringify({ ...t3, variants: { dark: { text: 'oklch(2 0 0)' } } })],
  ['unrecognized roles', '{"colors":{"fontFamily":"#abcdef"}}'],
  ['non-string colors', '{"colors":{"editor.background":"#fff","focusBorder":["#000"]}}'],
  [
    'a remote URL',
    '{"colors":{"editor.background":"#fff","focusBorder":"url(https://example.org)"}}',
  ],
])('rejects %s rather than returning a partial theme', (_, text) => {
  expect(parseThemeFile(text)).toBeNull()
})

test('older Harness themes keep their previous action and foreground in both modes', () => {
  const withoutActions = (colors: typeof native.dark) =>
    Struct.omit(colors, ['action', 'actionForeground'])

  const file = parseThemeFile(
    JSON.stringify({
      name: 'Legacy',
      dark: withoutActions(native.dark),
      light: withoutActions(native.light),
    }),
  )

  expect(file?.theme).toMatchObject({
    dark: { action: '#22ddff', actionForeground: '#000000' },
    light: { action: '#b13400', actionForeground: '#ffffff' },
  })
})

test('T3 action and selected sidebar colors stay separate from focus on reimport', () => {
  const file = parseThemeFile(
    JSON.stringify({
      name: 'Cove',
      version: 1,
      appearance: 'dark',
      colors: { accent: '#00ffff', messageAction: '#883344', sidebarRowSelected: '#234567' },
    }),
  )

  expect(file?.theme.appearance).toBe('dark')
  expect(file && parseThemeFile(serializeThemeFile(file.theme))?.singleMode).toBe('dark')

  expect(file?.theme.dark).toMatchObject({
    action: '#883344',
    actionForeground: '#ffffff',
    accent: '#00ffff',
    sidebarSelection: '#234567',
  })

  expect(file && parseThemeFile(serializeThemeFile(file.theme))?.theme).toEqual(file?.theme)
})

test('composites a translucent action foreground over the resolved T3 action fill', () => {
  const imported = parseThemeFile(
    JSON.stringify({
      name: 'Night',
      appearance: 'dark',
      version: 1,
      colors: { canvas: '#000000', messageAction: '#0000ff', messageActionForeground: '#ffffff80' },
    }),
  )

  expect(imported?.theme.dark.actionForeground).toBe('#8080ff')
})

test('composites a translucent VS Code button text over the button fill', () => {
  const imported = parseThemeFile(
    JSON.stringify({
      type: 'dark',
      colors: {
        'editor.background': '#000000',
        'button.background': '#0000ff',
        'button.foreground': '#ffffff80',
      },
    }),
  )

  expect(imported?.theme.dark).toMatchObject({
    accentForeground: '#8080ff',
    actionForeground: '#8080ff',
  })
})

test('a T3 foreground without a fill blends against the inherited action', () => {
  const imported = parseThemeFile(
    JSON.stringify({
      version: 1,
      name: 'Night',
      appearance: 'dark',
      colors: { canvas: '#000000', messageActionForeground: '#00000080' },
    }),
  )

  expect(imported?.theme.dark).toMatchObject({ action: '#e8e8e8', actionForeground: '#747474' })
})
