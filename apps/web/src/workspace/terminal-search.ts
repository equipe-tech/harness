import type { SearchAddon } from '@xterm/addon-search'
import type { Terminal } from '@xterm/xterm'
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

export const searchTerminal = (terminal: Terminal, addon: SearchAddon) => {
  let query = ''

  return (search: TerminalSearch | null) => {
    if (search === null || search.query === '') {
      query = ''

      addon.clearDecorations()

      return
    }

    const options = { incremental: search.query !== query, decorations: matchColors(terminal) }

    query = search.query

    if (search.direction === 'Previous') {
      addon.findPrevious(query, options)
    } else {
      addon.findNext(query, options)
    }
  }
}

export const matchesText = ({ index, count }: TerminalMatches) => {
  if (count === 0) {
    return 'No results'
  }

  return index < 0 ? `${count} results` : `${index + 1} of ${count}`
}
