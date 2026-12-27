import type { ITerminalOptions } from '@xterm/xterm'

import type { TerminalPreferences } from '../settings/terminal-preferences.ts'
import { reducedMotion } from '../settings/window-appearance.ts'
import { symbolFont } from './terminal-renderer.ts'
import { terminalTheme } from './terminal-theme.ts'

const cursorStyles = { Block: 'block', Bar: 'bar', Underline: 'underline' } as const

const quotedFont = (name: string) => `"${name.replaceAll(/["\\]/gu, String.raw`\$&`)}"`

const fontStack = (font: string, fallback: string) => {
  const name = font.trim()

  return [...(name === '' ? [] : [quotedFont(name)]), symbolFont, fallback].join(', ')
}

export const terminalLook = (
  container: HTMLElement,
  { theme, font, fontSize, lineHeight, cursor, cursorBlink, scrollback }: TerminalPreferences,
) =>
  ({
    fontFamily: fontStack(font, getComputedStyle(container).getPropertyValue('--type-mono')),
    fontSize,
    lineHeight: lineHeight / 100,
    cursorStyle: cursorStyles[cursor],
    cursorBlink: cursorBlink && !reducedMotion(document.documentElement),
    scrollback: scrollback * 1000,
    minimumContrastRatio: theme === 'Harness' ? 4.5 : 3,
    theme: terminalTheme(container, theme),
  }) satisfies ITerminalOptions
