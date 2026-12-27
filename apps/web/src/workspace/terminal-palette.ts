import type { ITheme } from '@xterm/xterm'

import { mix } from '../settings/rgb-color.ts'

export const terminalTokens = {
  background: '--surface-frame',
  foreground: '--ink-text',
  muted: '--ink-text-muted',
  faint: '--ink-text-faint',
  raised: '--surface-raised',
  red: '--status-failed',
  green: '--status-ready',
  yellow: '--status-waiting',
  blue: '--status-progress',
  magenta: '--status-merged',
  cyan: '--status-running',
} as const

type TerminalColors = Record<keyof typeof terminalTokens, string>

const brightness = 0.3

export const terminalPalette = (colors: TerminalColors) => {
  const { background, foreground, muted, faint, raised } = colors
  const { red, green, yellow, blue, magenta, cyan } = colors
  const bright = (color: string) => mix(color, foreground, brightness)

  return {
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    selectionBackground: mix(background, blue, 0.35),
    black: raised,
    red,
    green,
    yellow,
    blue,
    magenta,
    cyan,
    white: muted,
    brightBlack: faint,
    brightRed: bright(red),
    brightGreen: bright(green),
    brightYellow: bright(yellow),
    brightBlue: bright(blue),
    brightMagenta: bright(magenta),
    brightCyan: bright(cyan),
    brightWhite: foreground,
  } satisfies ITheme
}
