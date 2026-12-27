import { Struct } from 'effect'

import { strongestInk } from './rgb-color.ts'
import { tintPalette } from './theme-accent.ts'
import { themeVariables } from './theme-colors.ts'
import type { Palette } from './theme-colors.ts'

export const quickAccentVariables = (
  light: Palette,
  dark: Palette,
  tint: string,
  contrast: number,
) => ({
  ...Struct.pick(themeVariables(tintPalette(light, tint), tintPalette(dark, tint), contrast), [
    '--ink-primary',
    '--ink-on-primary',
    '--control-focus-ring',
    '--control-primary',
    '--control-primary-hover',
  ]),
  '--control-on-primary': strongestInk(tint),
})
