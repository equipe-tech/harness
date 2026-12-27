import { Schema } from 'effect'

const TerminalPresetName = Schema.Literals([
  'Catppuccin',
  'Tokyo Night',
  'Gruvbox',
  'Rose Pine',
  'Solarized',
  'GitHub',
  'Dracula',
  'Nord',
])

export type TerminalPresetName = typeof TerminalPresetName.Type

export const TerminalTheme = Schema.Literals(['Harness', ...TerminalPresetName.literals])

export type TerminalTheme = typeof TerminalTheme.Type

export const TerminalCursor = Schema.Literals(['Block', 'Bar', 'Underline'])

export const terminalRanges = {
  fontSize: { label: 'Font size', min: 9, max: 24, unit: ' px' },
  lineHeight: { label: 'Line height', min: 100, max: 180, unit: '%' },
  scrollback: { label: 'Scrollback', min: 1, max: 50, unit: 'k lines' },
} as const

const within = ({ min, max }: { readonly min: number; readonly max: number }) =>
  Schema.Int.check(Schema.isBetween({ minimum: min, maximum: max }))

export const terminalFontLimit = 80

export const TerminalPreferences = Schema.Struct({
  theme: TerminalTheme,
  font: Schema.String.check(Schema.isMaxLength(terminalFontLimit)),
  fontSize: within(terminalRanges.fontSize),
  lineHeight: within(terminalRanges.lineHeight),
  cursor: TerminalCursor,
  cursorBlink: Schema.Boolean,
  scrollback: within(terminalRanges.scrollback),
})

export type TerminalPreferences = typeof TerminalPreferences.Type

export const defaultTerminal: TerminalPreferences = {
  theme: 'Harness',
  font: '',
  fontSize: 12,
  lineHeight: 120,
  cursor: 'Block',
  cursorBlink: true,
  scrollback: 5,
}
