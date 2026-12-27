import type { TerminalFrame, TerminalSize } from '@harness/contracts/user-terminal'
import type { Terminal } from '@xterm/xterm'

import { isTerminalShortcut } from './terminal-shortcut.ts'
import { terminalTheme } from './terminal-theme.ts'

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

const adoptSheet = () => {
  const sheet = new CSSStyleSheet()

  document.adoptedStyleSheets.push(sheet)

  return {
    sheet,
    remove: () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((other) => other !== sheet)
    },
  }
}

const mirrorBlockedStyles = (element: HTMLElement) => {
  const { sheet, remove } = adoptSheet()

  const screen = element.querySelector('.xterm-screen') ?? element
  let current = ''

  const mirror = () => {
    const styles = Array.from(screen.querySelectorAll(':scope > style'))
    const text = styles.map(({ textContent }) => textContent).join('\n')

    if (text !== current) {
      current = text

      sheet.replaceSync(text)
    }

    for (const style of styles) {
      observer.observe(style, { childList: true, characterData: true, subtree: true })
    }
  }

  const observer = new MutationObserver(mirror)

  observer.observe(screen, { childList: true })

  mirror()

  return () => {
    observer.disconnect()

    remove()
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

  return (container: HTMLElement, { typed, resized }: ScreenEvents) => {
    const base = adoptSheet()

    base.sheet.replaceSync(styles.default)

    const terminal = new xterm.Terminal({
      fontFamily: getComputedStyle(container).getPropertyValue('--type-mono'),
      fontSize: 12,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 5000,
      minimumContrastRatio: 4.5,
      theme: terminalTheme(container),
      linkHandler: { activate: openLink },
    })

    const fitting = new fit.FitAddon()
    let replaying = false
    let releaseStyles: (() => void) | undefined

    terminal.loadAddon(fitting)

    terminal.loadAddon(new links.WebLinksAddon(openLink))

    terminal.attachCustomKeyEventHandler((event) => !isTerminalShortcut(event))

    muteReplayedQueries(terminal, () => replaying)

    terminal.open(container)

    const renderInDom = () => {
      if (terminal.element) {
        releaseStyles = mirrorBlockedStyles(terminal.element)
      }
    }

    try {
      const renderer = new webgl.WebglAddon()

      renderer.onContextLoss(() => {
        renderer.dispose()

        renderInDom()
      })

      terminal.loadAddon(renderer)
    } catch {
      renderInDom()
    }

    const resize = () => {
      const size = fitting.proposeDimensions()

      if (!size || !(size.cols > 1) || !(size.rows > 0)) {
        return
      }

      const cols = Math.min(size.cols, largestSide)
      const rows = Math.min(size.rows, largestSide)

      terminal.resize(cols, rows)

      resized({ cols, rows })
    }

    terminal.onData(typed)

    resize()

    const sizes = new ResizeObserver(resize)

    sizes.observe(container)

    const themes = new MutationObserver(() => {
      terminal.options.theme = terminalTheme(container)
    })

    themes.observe(document.documentElement, { attributes: true })

    terminal.focus()

    return {
      show: ({ _tag, output }: TerminalFrame) =>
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

        terminal.dispose()

        releaseStyles?.()

        base.remove()
      },
    }
  }
}
