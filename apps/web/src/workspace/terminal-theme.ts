import { Record } from 'effect'

import { terminalPalette, terminalTokens } from './terminal-palette.ts'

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

export const terminalTheme = (container: Element) => {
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
