import { expect, test } from 'bun:test'

import { Array } from 'effect'

import { accentPalette, tintPalette } from './theme-accent.ts'
import { builtInThemes, generatePalette, themeVariables } from './theme-colors.ts'

const harness = Array.getUnsafe(builtInThemes, 0)
const { light, dark } = harness

test('chooses text independently for canvas and accent on opposite sides of the contrast cutoff', () => {
  const palette = generatePalette('light', '#757575', '#767676')

  expect(palette).toMatchObject({
    canvas: '#757575',
    accent: '#767676',
    text: '#ffffff',
    accentForeground: '#000000',
  })
})

test('keeps untouched edges and states translucent when editing either mode', () => {
  const variables = themeVariables(
    { ...light, border: '#abcdef', sidebar: '#123456', keyword: '#226644' },
    {
      ...dark,
      accent: '#bada55',
      hover: '#112233',
      sidebarHover: '#223344',
      messageSurface: '#334455',
    },
    100,
  )

  expect(variables).toMatchObject({
    '--ink-text': 'light-dark(#121212, #eeeeee)',
    '--ink-primary': 'light-dark(#121212, #bada55)',
    '--control-primary': 'light-dark(#1e1e1e, #e8e8e8)',
    '--surface-frame': 'light-dark(#123456, #0a0a0a)',
    '--edge-default': 'light-dark(#abcdef, oklch(1 0 0 / 0.05))',
    '--state-hover': 'light-dark(oklch(0 0 0 / 0.04), #112233)',
    '--state-selected': 'light-dark(oklch(0 0 0 / 0.06), oklch(1 0 0 / 0.08))',
    '--theme-sidebar-hover': 'light-dark(oklch(0 0 0 / 0.04), #223344)',
    '--theme-message-surface': 'light-dark(#fcfcfc, #334455)',
    '--theme-syntax-keyword': 'light-dark(#226644, #f97583)',
  })
})

test('applies contrast to ink and edges without tinting the canvas', () => {
  const day = { ...light, text: '#444444' }
  const night = { ...dark, text: '#bbbbbb' }
  const low = themeVariables(day, night, 75)
  const high = themeVariables(day, night, 125)

  expect(low['--ink-text']).toBe('light-dark(#707070, #919191)')
  expect(high['--ink-text']).toBe('light-dark(#333333, #cccccc)')
  expect(low['--edge-default']).toContain('transparent 25%')
  expect(high['--edge-default']).toContain('#ffffff 5%')
  expect(high['--surface-sheet']).toBe('light-dark(#f4f4f4, #111111)')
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

test('an accent leaves pressed, selected, action, sidebar and status colors alone', () => {
  const changed = accentPalette(dark, '#8e4ec6')

  expect(changed).toMatchObject({
    accent: '#8e4ec6',
    focus: '#8e4ec6',
    selection: '#242424',
    sidebarSelection: '#1d1d1d',
    action: '#e8e8e8',
    actionForeground: '#1e1e1e',
    success: '#43a84c',
    error: '#f4514f',
  })

  expect(themeVariables(light, changed)).toMatchObject({
    '--ink-primary': 'light-dark(#121212, #8e4ec6)',
    '--state-selected': 'light-dark(oklch(0 0 0 / 0.06), oklch(1 0 0 / 0.08))',
    '--state-press': 'light-dark(oklch(0 0 0 / 0.09), oklch(1 0 0 / 0.12))',
    '--control-primary': 'light-dark(#1e1e1e, #e8e8e8)',
    '--control-on-primary': 'light-dark(#ffffff, #1e1e1e)',
  })
})

test('the quick accent tints action controls with readable text and leaves the rest alone', () => {
  const purple = themeVariables(tintPalette(light, '#8e4ec6'), tintPalette(dark, '#8e4ec6'))
  const yellow = themeVariables(tintPalette(light, '#ffb224'), tintPalette(dark, '#ffb224'))

  expect(purple).toMatchObject({
    '--control-primary': 'light-dark(#8e4ec6, #8e4ec6)',
    '--control-on-primary': 'light-dark(#ffffff, #ffffff)',
    '--state-selected': 'light-dark(oklch(0 0 0 / 0.06), oklch(1 0 0 / 0.08))',
    '--status-ready': 'light-dark(#33903c, #43a84c)',
  })

  expect(yellow['--control-on-primary']).toBe('light-dark(#000000, #000000)')
})
