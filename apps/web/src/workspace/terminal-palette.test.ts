import { expect, test } from 'bun:test'

import { terminalPalette } from './terminal-palette.ts'

test('separates every bright color from its normal one and keeps the theme colors as they are', () => {
  const palette = terminalPalette({
    background: '#000000',
    foreground: '#ffffff',
    muted: '#aaaaaa',
    faint: '#777777',
    raised: '#222222',
    red: '#c80000',
    green: '#00c800',
    yellow: '#c8c800',
    blue: '#0000c8',
    magenta: '#c800c8',
    cyan: '#00c8c8',
  })

  expect(palette).toMatchObject({ red: '#c80000', brightRed: '#d94d4d' })

  expect(palette).toMatchObject({
    white: '#aaaaaa',
    brightBlack: '#777777',
    brightWhite: '#ffffff',
  })

  const { cursor, cursorAccent, foreground, background, ...colors } = palette

  expect(new Set(Object.values(colors)).size).toBe(17)

  expect([cursor, cursorAccent]).toEqual([foreground, background])
})
