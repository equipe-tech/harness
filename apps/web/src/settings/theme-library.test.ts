import { expect, test } from 'bun:test'

import { builtInThemes } from './theme-colors.ts'
import {
  availableName,
  defaultThemes,
  removeTheme,
  saveTheme,
  selectedTheme,
} from './theme-library.ts'

const ink = { ...builtInThemes[0], name: 'Ink' }

test('renaming a shared palette moves both selections without creating a second copy', () => {
  const shared = { ...defaultThemes, light: 'Ink', dark: 'Ink', custom: [ink] }

  const renamed = saveTheme(shared, 'dark', 'Ink', {
    ...ink,
    name: 'Plum',
    light: { ...ink.light, accent: '#550065' },
  })

  expect(selectedTheme(renamed, 'light').light.accent).toBe('#550065')
  expect(selectedTheme(renamed, 'dark').name).toBe('Plum')
  expect(renamed.custom.map(({ name }) => name)).toEqual(['Plum'])
})

test('adding and deleting a dark theme leaves the independent light choice and contrast alone', () => {
  const library = { ...defaultThemes, light: 'Iris', contrast: 112, custom: [ink] }
  const name = availableName(library, 'ink')
  const saved = saveTheme(library, 'dark', null, { ...ink, name })

  expect(selectedTheme(saved, 'dark').name).toBe('ink copy')
  expect(selectedTheme(saved, 'light').name).toBe('Iris')

  expect(removeTheme(saved, name)).toEqual({
    light: 'Iris',
    dark: 'Harness',
    contrast: 112,
    custom: [ink],
  })
})
