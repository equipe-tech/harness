import type { WebglAddon } from '@xterm/addon-webgl'
import type { Terminal } from '@xterm/xterm'

export const symbolFont = "'Symbols Nerd Font Mono'"

const symbolSample = '\uE0A0'

export const adoptSheet = () => {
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

const loadSymbols = () =>
  document.fonts.load(`12px ${symbolFont}`, symbolSample).then(
    (fonts) => fonts.length > 0,
    () => false,
  )

export const installRenderer = (terminal: Terminal, Webgl: typeof WebglAddon) => {
  let disposed = false
  let webgl: WebglAddon | undefined
  let releaseStyles: (() => void) | undefined

  const renderInDom = () => {
    if (terminal.element) {
      releaseStyles = mirrorBlockedStyles(terminal.element)
    }
  }

  try {
    const renderer = new Webgl()

    renderer.onContextLoss(() => {
      renderer.dispose()

      webgl = undefined

      renderInDom()
    })

    terminal.loadAddon(renderer)

    webgl = renderer
  } catch {
    renderInDom()
  }

  const redraw = (loaded: boolean) => {
    if (loaded && !disposed) {
      webgl?.clearTextureAtlas()

      terminal.refresh(0, terminal.rows - 1)
    }
  }

  void loadSymbols().then(redraw)

  return () => {
    disposed = true

    releaseStyles?.()
  }
}
