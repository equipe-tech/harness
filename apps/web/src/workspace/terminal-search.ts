import type { SearchAddon } from '@xterm/addon-search'
import type { IMarker, Terminal } from '@xterm/xterm'
import { Schema } from 'effect'

import { mix } from '../settings/rgb-color.ts'

export const TerminalSearch = Schema.Struct({
  query: Schema.String,
  direction: Schema.Literals(['Previous', 'Next']),
  step: Schema.Natural,
})

export type TerminalSearch = typeof TerminalSearch.Type

export const TerminalMatches = Schema.Struct({ index: Schema.Int, count: Schema.Natural })

export type TerminalMatches = typeof TerminalMatches.Type

const matchColors = ({ options: { theme } }: Terminal) => {
  const background = theme?.background ?? '#000000'
  const accent = theme?.yellow ?? '#ffff00'

  return {
    matchBackground: mix(background, accent, 0.3),
    matchOverviewRuler: accent,
    activeMatchBackground: mix(background, accent, 0.6),
    activeMatchBorder: accent,
    activeMatchColorOverviewRuler: accent,
  }
}

const keepMatch = (terminal: Terminal) => {
  let match: { readonly marker: IMarker; readonly column: number; readonly length: number } | null =
    null

  const forget = () => {
    match?.marker.dispose()

    match = null
  }

  return {
    forget,
    save: () => {
      forget()

      const position = terminal.getSelectionPosition()

      if (position) {
        const { start, end } = position
        const { baseY, cursorY } = terminal.buffer.active

        match = {
          marker: terminal.registerMarker(start.y - baseY - cursorY),
          column: start.x,
          length: (end.y - start.y) * terminal.cols + end.x - start.x,
        }
      }
    },
    restore: () => {
      if (match && match.marker.line >= 0 && !terminal.hasSelection()) {
        terminal.select(match.column, match.marker.line, match.length)
      }
    },
  }
}

export const searchTerminal = (terminal: Terminal, addon: SearchAddon) => {
  const match = keepMatch(terminal)
  let query = ''

  return (search: TerminalSearch | null) => {
    if (search === null || search.query === '') {
      query = ''

      match.forget()

      addon.clearDecorations()

      return
    }

    const options = { incremental: search.query !== query, decorations: matchColors(terminal) }

    query = search.query

    match.restore()

    if (search.direction === 'Previous') {
      addon.findPrevious(query, options)
    } else {
      addon.findNext(query, options)
    }

    match.save()
  }
}

export const matchesText = ({ index, count }: TerminalMatches) => {
  if (count === 0) {
    return 'No results'
  }

  return index < 0 ? `${count} results` : `${index + 1} of ${count}`
}
