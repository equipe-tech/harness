import { expect, test } from 'bun:test'

import { Array, Schema } from 'effect'

import {
  builtInThemes,
  ColorTheme,
  generatePalette,
  Palette,
  themeVariables,
} from './theme-colors.ts'

const harness = Array.getUnsafe(builtInThemes, 0)
const { light, dark } = harness

test('requires a complete RGB palette and a trimmed name of at most 48 characters', () => {
  const valid = Schema.is(ColorTheme)
  const { bracket, ...incomplete } = dark

  expect(valid({ ...harness, name: 'a'.repeat(48), dark: { ...dark, bracket: '#Aa00Ff' } })).toBe(
    true,
  )

  expect(valid({ ...harness, name: 'a'.repeat(49) })).toBe(false)
  expect(valid({ ...harness, name: '' })).toBe(false)
  expect(valid({ ...harness, name: ' draft ' })).toBe(false)
  expect(valid({ ...harness, dark: incomplete })).toBe(false)
  expect(valid({ ...harness, dark: { ...dark, bracket: bracket + '80' } })).toBe(false)
  expect(valid({ ...harness, light: { ...light, input: '#abc' } })).toBe(false)
})

test('chooses text independently for canvas and accent on opposite sides of the contrast cutoff', () => {
  const palette = generatePalette('light', '#757575', '#767676')

  expect(palette).toMatchObject({
    canvas: '#757575',
    accent: '#767676',
    text: '#ffffff',
    accentForeground: '#000000',
  })
})

test('keeps unfinished color edits out of generated palettes and CSS values', () => {
  const unsafe = '#123456); background: url(bad)'
  const generated = generatePalette('dark', unsafe, '#f')
  const variables = themeVariables(light, { ...dark, text: unsafe, accent: '#bada55' }, 100)

  expect(Schema.is(Palette)(generated)).toBe(true)
  expect(variables['--ink-text']).toBe('light-dark(#121212, #eeeeee)')
  expect(variables['--control-primary']).toBe('light-dark(#1e1e1e, #bada55)')
  expect(Object.values(variables).join('')).not.toContain('url(')
})

test('returns no overrides after restoring Harness values regardless of object identity or hex case', () => {
  expect(themeVariables({ ...light, canvas: '#F4F4F4' }, { ...dark }, 100)).toEqual({})
})

test('keeps untouched edges and states translucent when editing either mode', () => {
  const variables = themeVariables(
    { ...light, border: '#abcdef', sidebar: '#123456', keyword: '#226644' },
    { ...dark, hover: '#112233', sidebarHover: '#223344', messageSurface: '#334455' },
    100,
  )

  expect(variables).toMatchObject({
    '--surface-frame': 'light-dark(#123456, #0a0a0a)',
    '--edge-default': 'light-dark(#abcdef, oklch(1 0 0 / 0.05))',
    '--state-hover': 'light-dark(oklch(0 0 0 / 0.04), #112233)',
    '--state-selected': 'light-dark(oklch(0 0 0 / 0.06), oklch(1 0 0 / 0.08))',
    '--theme-sidebar-hover': 'light-dark(oklch(0 0 0 / 0.04), #223344)',
    '--theme-message-surface': 'light-dark(#fcfcfc, #334455)',
    '--theme-syntax-keyword': 'light-dark(#226644, #f97583)',
  })
})

test('clamps contrast on ink and edges without tinting the canvas', () => {
  const day = { ...light, text: '#444444' }
  const night = { ...dark, text: '#bbbbbb' }
  const low = themeVariables(day, night, 0)
  const high = themeVariables(day, night, 200)

  expect(low['--ink-text']).toBe('light-dark(#707070, #919191)')
  expect(high['--ink-text']).toBe('light-dark(#333333, #cccccc)')
  expect(low['--edge-default']).toContain('transparent 25%')
  expect(high['--edge-default']).toContain('#ffffff 5%')
  expect(high['--surface-sheet']).toBe('light-dark(#f4f4f4, #111111)')
  expect(themeVariables(light, dark, Number.NaN)).toEqual({})
})

test('draws a border on the line from canvas to text as translucent text, like the Harness edges', () => {
  const night = { ...dark, canvas: '#000000', text: '#ffffff', border: '#141414' }
  const variables = themeVariables(light, night, 100)

  expect(variables['--edge-default']).toBe('light-dark(oklch(0 0 0 / 0.06), #ffffff14)')
  expect(variables['--edge-soft']).toBe('light-dark(oklch(0 0 0 / 0.04), #ffffff0f)')

  expect(themeVariables(light, { ...night, border: '#401414' }, 100)['--edge-default']).toBe(
    'light-dark(oklch(0 0 0 / 0.06), #401414)',
  )
})
