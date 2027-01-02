import type { TerminalFrame, TerminalSize } from '@harness/contracts/user-terminal'
import type { Terminal } from '@xterm/xterm'

import type { TerminalPreferences } from '../settings/terminal-preferences.ts'
import { systemDark } from '../settings/window-appearance.ts'
import { trackCommands } from './terminal-commands.ts'
import { linkFiles } from './terminal-file-links.ts'
import { terminalLook } from './terminal-look.ts'
import { adoptSheet, installRenderer } from './terminal-renderer.ts'
import { searchTerminal } from './terminal-search.ts'
import type { TerminalMatches } from './terminal-search.ts'
import { keepUnchangedSelection, watchTerminalSelection } from './terminal-selection.ts'
import type { TerminalSelection } from './terminal-selection.ts'
import { isTerminalShortcut, terminalAction } from './terminal-shortcut.ts'
import { openWebLink } from './web-links.ts'

const largestSide = 1000

type ScreenEvents = {
  readonly typed: (data: string) => void
  readonly resized: (size: TerminalSize) => void
  readonly searched: () => void
  readonly matched: (matches: TerminalMatches) => void
  readonly openedFile: Parameters<typeof linkFiles>[1]
  readonly selected: (selection: TerminalSelection | null) => void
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

const openLink = (_event: MouseEvent, address: string) => openWebLink(address)

export const loadTerminalScreen = async () => {
  const [xterm, fit, webgl, links, search, styles] = await Promise.all([
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
    import('@xterm/addon-webgl'),
    import('@xterm/addon-web-links'),
    import('@xterm/addon-search'),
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
      allowProposedApi: true,
      disableStdin: events === undefined,
      linkHandler: { activate: openLink },
    })

    const fitting = new fit.FitAddon()
    let replaying = false

    terminal.loadAddon(fitting)

    terminal.loadAddon(new links.WebLinksAddon(openLink))

    const finder = new search.SearchAddon()

    terminal.loadAddon(finder)

    const commands = trackCommands(terminal)

    const files = events && linkFiles(terminal, events.openedFile)

    if (events) {
      finder.onDidChangeResults(({ resultIndex, resultCount }) =>
        events.matched({ index: resultIndex, count: resultCount }),
      )
    }

    const run = {
      Find: () => events?.searched(),
      PreviousCommand: () => commands.jump('Previous'),
      NextCommand: () => commands.jump('Next'),
    }

    terminal.attachCustomKeyEventHandler((event) => {
      const action = terminalAction(event, /mac|iphone|ipad/iu.test(navigator.userAgent))

      if (action === undefined) {
        return !isTerminalShortcut(event)
      }

      event.preventDefault()

      if (event.type === 'keydown') {
        run[action]()
      }

      return false
    })

    muteReplayedQueries(terminal, () => replaying)

    terminal.open(container)

    const releaseRenderer = installRenderer(terminal, webgl.WebglAddon)
    const watchOutput = keepUnchangedSelection(terminal)
    const releaseSelection = events && watchTerminalSelection(terminal, container, events.selected)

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
      find: searchTerminal(terminal, finder),
      focus: () => terminal.focus(),
      clearSelection: () => terminal.clearSelection(),
      show: ({ _tag, output }: Pick<TerminalFrame, '_tag' | 'output'>) =>
        new Promise<void>((resolve) => {
          if (_tag === 'Snapshot') {
            terminal.reset()

            commands.reset()

            files?.reset()

            replaying = true
          }

          const written = watchOutput()

          terminal.write(output, () => {
            written()

            replaying = false

            resolve()
          })
        }),
      dispose: () => {
        sizes.disconnect()

        themes.disconnect()

        system.removeEventListener('change', refresh)

        releaseRenderer()

        releaseSelection?.()

        terminal.dispose()

        base.remove()

        container.style.background = ''
      },
    }
  }
}
