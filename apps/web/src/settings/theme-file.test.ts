import { expect, test } from 'bun:test'

import { Schema } from 'effect'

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

const t3 = { version: 1, name: 'Ink', appearance: 'light', colors: { canvas: '#fff' } }

test.each([
  ['broken JSON', '{'],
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
