import { Effect } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { inputClass } from '#components/Input'

import { matchesText } from '../terminal-search.ts'
import type { TerminalMatches, TerminalSearch } from '../terminal-search.ts'

type SearchActions<M> = {
  readonly edited: (query: string) => M
  readonly stepped: (direction: TerminalSearch['direction']) => M
  readonly closed: M
}

const FocusSearch = Mount.make('FocusTerminalSearch', {}, (input: HTMLInputElement) =>
  Effect.sync(() => {
    input.focus()

    input.select()

    return Component.noop
  }),
)

const iconButton = buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })

export const terminalSearchBar = <M>(
  h: Html.H<M>,
  key: string,
  { query }: TerminalSearch,
  matches: TerminalMatches | null,
  { edited, stepped, closed }: SearchActions<M>,
) => {
  const step = (label: string, name: 'chevronUp' | 'chevronDown', message: M) =>
    h.button
      .class(iconButton)
      .attrs({ type: 'button', 'aria-label': label, title: label })
      .disabled(query === '')
      .on('click', message)
      .children(icon(h, name))

  return h.div
    .key(key)
    .class('terminal-search')
    .attrs({ role: 'search', 'aria-label': 'Terminal' })
    .children(
      h.input
        .class(inputClass({ size: 'sm' }))
        .attrs({ type: 'text', 'aria-label': 'Find', placeholder: 'Find', spellcheck: 'false' })
        .value(query)
        .onMount(FocusSearch())
        .on('input', ({ value }) => edited(value))
        .on(
          'keydown',
          (press) => {
            if (press.composing) {
              return undefined
            }

            if (press.key === 'Enter') {
              return stepped(press.shift ? 'Previous' : 'Next')
            }

            return press.key === 'Escape' ? closed : undefined
          },
          { preventDefault: true },
        ),
      h.span
        .class('terminal-matches')
        .attr('role', 'status')
        .children(query === '' || matches === null ? '' : matchesText(matches)),
      step('Previous match', 'chevronUp', stepped('Previous')),
      step('Next match', 'chevronDown', stepped('Next')),
      h.button
        .class(iconButton)
        .attrs({ type: 'button', 'aria-label': 'Close search', title: 'Close search' })
        .on('click', closed)
        .children(icon(h, 'close')),
    )
}
