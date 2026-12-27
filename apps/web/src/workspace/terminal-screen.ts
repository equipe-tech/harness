import type { TerminalFrame, TerminalSize } from '@harness/contracts/user-terminal'
import type { Terminal } from '@xterm/xterm'

import type { TerminalPreferences } from '../settings/terminal-preferences.ts'
import { systemDark } from '../settings/window-appearance.ts'
import { terminalLook } from './terminal-look.ts'
import { adoptSheet, installRenderer } from './terminal-renderer.ts'
import { isTerminalShortcut } from './terminal-shortcut.ts'

const largestSide = 1000

type ScreenEvents = {
  readonly typed: (data: string) => void
  readonly resized: (size: TerminalSize) => void
}

const queries = [
  { final: 'c' },
  { prefix: '>', final: 'c' },
  { final: 'n' },
  { prefix: '?', final: 'n' },
  { intermediates: '$', final: 'p' },
  { prefix: '?', intermediates: '$', final: 'p' },
] as const

const colorQueries = [4, 10, 11, 12]

const muteReplayedQueries = ({ parser }: Terminal, replaying: () => boolean) => {
  for (const query of queries) {
    parser.registerCsiHandler(query, replaying)
  }

  parser.registerDcsHandler({ intermediates: '$', final: 'q' }, replaying)

  for (const code of colorQueries) {
    parser.registerOscHandler(code, (data) => replaying() && data.includes('?'))
  }
}

const openLink = (_event: MouseEvent, address: string) => {
  const url = URL.parse(address)

  if (url?.protocol === 'http:' || url?.protocol === 'https:') {
    window.open(url.href, '_blank', 'noopener,noreferrer')
  }
}

export const loadTerminalScreen = async () => {
  const [xterm, fit, webgl, links, styles] = await Promise.all([
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
    import('@xterm/addon-webgl'),
    import('@xterm/addon-web-links'),
    import('@xterm/xterm/css/xterm.css', { with: { type: 'text' } }),
    document.fonts.load("12px 'Geist Mono'").catch(() => []),
  ])

  return (container: HTMLElement, initial: TerminalPreferences, events?: ScreenEvents) => {
    const base = adoptSheet()
    let preferences = initial
    let sent: TerminalSize | undefined

    base.sheet.replaceSync(styles.default)

    const terminal = new xterm.Terminal({
      ...terminalLook(container, preferences),
      disableStdin: events === undefined,
      linkHandler: { activate: openLink },
    })

    const fitting = new fit.FitAddon()
    let replaying = false

    terminal.loadAddon(fitting)

    terminal.loadAddon(new links.WebLinksAddon(openLink))

    terminal.attachCustomKeyEventHandler((event) => !isTerminalShortcut(event))

    muteReplayedQueries(terminal, () => replaying)

    terminal.open(container)

    const releaseRenderer = installRenderer(terminal, webgl.WebglAddon)

    const paintFrame = () => {
      container.style.background = terminal.options.theme?.background ?? ''
    }

    paintFrame()

    const resize = () => {
      const size = fitting.proposeDimensions()

      if (!size || !(size.cols > 1) || !(size.rows > 0)) {
        return
      }

      const cols = Math.min(size.cols, largestSide)
      const rows = Math.min(size.rows, largestSide)

      terminal.resize(cols, rows)

      if (cols !== sent?.cols || rows !== sent.rows) {
        sent = { cols, rows }

        events?.resized(sent)
      }
    }

    if (events) {
      terminal.onData(events.typed)
    }

    resize()

    const restyle = (next: TerminalPreferences) => {
      preferences = next

      terminal.options = terminalLook(container, next)

      paintFrame()

      resize()
    }

    const sizes = new ResizeObserver(resize)

    sizes.observe(container)

    const refresh = () => restyle(preferences)
    const themes = new MutationObserver(refresh)
    const system = matchMedia(systemDark)

    system.addEventListener('change', refresh)

    themes.observe(document.documentElement, { attributes: true })

    if (events) {
      terminal.focus()
    }

    return {
      restyle,
      show: ({ _tag, output }: Pick<TerminalFrame, '_tag' | 'output'>) =>
        new Promise<void>((resolve) => {
          if (_tag === 'Snapshot') {
            terminal.reset()

            replaying = true
          }

          terminal.write(output, () => {
            replaying = false

            resolve()
          })
        }),
      dispose: () => {
        sizes.disconnect()

        themes.disconnect()

        system.removeEventListener('change', refresh)

        releaseRenderer()

        terminal.dispose()

        base.remove()

        container.style.background = ''
      },
    }
  }
}
