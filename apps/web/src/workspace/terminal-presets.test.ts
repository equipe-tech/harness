import { expect, test } from 'bun:test'

import { TerminalTheme } from '../settings/terminal-preferences.ts'
import { presetPalette } from './terminal-presets.ts'

test('gives every bundled theme a complete palette and follows the mode only where a light one exists', () => {
  for (const name of TerminalTheme.literals) {
    if (name === 'Harness') {
      continue
    }

    for (const mode of ['light', 'dark'] as const) {
      const colors = Object.values(presetPalette(name, mode))

      expect(colors).toHaveLength(22)

      expect(colors).not.toContain('#808080')

      expect(colors.every((color) => /^#[0-9a-f]{6}$/u.test(String(color)))).toBe(true)
    }
  }

  expect(presetPalette('Catppuccin', 'light')).toMatchObject({
    background: '#eff1f5',
    red: '#d20f39',
    brightWhite: '#6c6f85',
  })

  expect(presetPalette('Catppuccin', 'dark').background).toBe('#1e1e2e')

  expect(presetPalette('Nord', 'light').background).toBe('#2e3440')
})
