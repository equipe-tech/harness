import { Schema } from 'effect'

import { readable, strongestInk } from './rgb-color.ts'
import type { Palette } from './theme-colors.ts'

export const Accent = Schema.Literals([
  'Theme',
  'Blue',
  'Purple',
  'Pink',
  'Red',
  'Orange',
  'Yellow',
  'Green',
])

export type Accent = typeof Accent.Type

export const swatches = {
  Blue: '#3e8ef7',
  Purple: '#8e4ec6',
  Pink: '#c2298a',
  Red: '#e5484d',
  Orange: '#f76b15',
  Yellow: '#ffb224',
  Green: '#30a46c',
}

export const accentPalette = (palette: Palette, accent: string): Palette => ({
  ...palette,
  accent,
  accentForeground: strongestInk(accent),
  focus: readable(accent, palette.canvas, 3),
})

export const tintPalette = (palette: Palette, tint: string): Palette => ({
  ...accentPalette(palette, tint),
  action: tint,
  actionForeground: strongestInk(tint),
})

type ActionPalette = Pick<Palette, 'accent' | 'accentForeground'> &
  Partial<Pick<Palette, 'action' | 'actionForeground'>>

export const actionColors = (colors: ActionPalette) => ({
  action: colors.action ?? colors.accent,
  actionForeground:
    colors.actionForeground ??
    (colors.action ? strongestInk(colors.action) : colors.accentForeground),
})
