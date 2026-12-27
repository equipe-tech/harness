import type { ITheme } from '@xterm/xterm'
import { Record } from 'effect'

import { luminance } from '../settings/rgb-color.ts'
import type { TerminalTheme } from '../settings/terminal-preferences.ts'
import { terminalPalette, terminalTokens } from './terminal-palette.ts'
import { presetPalette } from './terminal-presets.ts'

const hex = (channel: number) => channel.toString(16).padStart(2, '0')

const pixelReader = () => {
  const canvas = document.createElement('canvas')

  canvas.width = 1

  canvas.height = 1

  const context = canvas.getContext('2d', { willReadFrequently: true })

  return (color: string) => {
    if (!context) {
      return '#808080'
    }

    context.clearRect(0, 0, 1, 1)

    context.fillStyle = color

    context.fillRect(0, 0, 1, 1)

    const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data

    return `#${hex(red)}${hex(green)}${hex(blue)}`
  }
}

const harnessTheme = (container: Element) => {
  const probe = document.createElement('span')
  const read = pixelReader()

  container.append(probe)

  const colors = Record.map(terminalTokens, (token) => {
    probe.style.color = `var(${token})`

    return read(getComputedStyle(probe).color)
  })

  probe.remove()

  return terminalPalette(colors)
}

export const terminalTheme = (container: Element, name: TerminalTheme): ITheme => {
  const harness = harnessTheme(container)

  if (name === 'Harness') {
    return harness
  }

  const light = luminance(harness.background) > luminance(harness.foreground)

  return presetPalette(name, light ? 'light' : 'dark')
}
