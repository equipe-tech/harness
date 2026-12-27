import type { ITheme } from '@xterm/xterm'

const themeTokens = {
  background: '--surface-frame',
  foreground: '--ink-text',
  cursor: '--ink-text',
  cursorAccent: '--surface-frame',
  black: '--surface-raised',
  brightBlack: '--ink-text-faint',
  white: '--ink-text-muted',
  brightWhite: '--ink-text',
  red: '--status-failed',
  brightRed: '--status-failed',
  green: '--status-ready',
  brightGreen: '--status-ready',
  yellow: '--status-waiting',
  brightYellow: '--status-waiting',
  blue: '--status-progress',
  brightBlue: '--status-progress',
  magenta: '--status-merged',
  brightMagenta: '--status-merged',
  cyan: '--status-running',
  brightCyan: '--status-running',
} as const satisfies Partial<Record<keyof ITheme, string>>

const hex = (channel: number) => channel.toString(16).padStart(2, '0')

const pixelReader = () => {
  const canvas = document.createElement('canvas')

  canvas.width = 1

  canvas.height = 1

  const context = canvas.getContext('2d', { willReadFrequently: true })

  return (color: string) => {
    if (!context) {
      return undefined
    }

    context.clearRect(0, 0, 1, 1)

    context.fillStyle = color

    context.fillRect(0, 0, 1, 1)

    const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data

    return `#${hex(red)}${hex(green)}${hex(blue)}`
  }
}

export const terminalTheme = (container: Element): ITheme => {
  const probe = document.createElement('span')
  const read = pixelReader()

  container.append(probe)

  const colors = Object.fromEntries(
    Object.entries(themeTokens).map(([name, token]) => {
      probe.style.color = `var(${token})`

      return [name, read(getComputedStyle(probe).color)]
    }),
  )

  probe.remove()

  return { ...colors, selectionBackground: `${colors['brightBlack'] ?? '#808080'}66` }
}
