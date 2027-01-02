import { Effect, Schema } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { shiftedBox } from '../selection-placement.ts'
import type { TerminalSelection } from '../terminal-selection.ts'
import { citesSelection, PlaceToolbar, toolbarClass, ToolbarPlace } from './PassageAction.ts'

export const TerminalExcerpt = Schema.Struct({
  source: Schema.Struct({
    startLine: Schema.Natural,
    endLine: Schema.Natural,
    text: Schema.NonEmptyString,
  }),
  place: ToolbarPlace,
})

export const terminalExcerpt = (
  container: HTMLElement,
  { text, startLine, endLine, bounds, selection, anchorLeft, releaseX }: TerminalSelection,
): typeof TerminalExcerpt.Type => {
  const origin = (container.parentElement ?? container).getBoundingClientRect()

  return {
    source: { text, startLine, endLine },
    place: {
      bounds: shiftedBox(bounds, origin),
      selection: shiftedBox(selection, origin),
      anchorLeft: anchorLeft - origin.left,
      releaseX: releaseX === null ? null : releaseX - origin.left,
      touchClearance: 0,
    },
  }
}

const PressCite = Mount.make('PressTerminalCite', {}, (button: HTMLButtonElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listening = new AbortController()

      button.ownerDocument.addEventListener(
        'keydown',
        (event) => {
          if (citesSelection(event) && !event.isComposing && !button.disabled) {
            event.preventDefault()

            event.stopPropagation()

            button.click()
          }
        },
        { capture: true, signal: listening.signal },
      )

      return listening
    }),
    (listening) => Effect.sync(() => listening.abort()),
  ).pipe(Effect.as(Component.noop)),
)

export const terminalCiteToolbar = <M>(
  h: Html.H<M>,
  { place }: typeof TerminalExcerpt.Type,
  refused: boolean,
  clicked: M,
) => {
  const label = refused ? 'Cannot add citation' : 'Cite'

  return h.div
    .key('cite')
    .class(toolbarClass)
    .attrs({ role: 'toolbar', 'aria-label': 'Selection actions' })
    .onMount(PlaceToolbar({ place, label }))
    .on('pointerdown', () => undefined, { preventDefault: true })
    .on('mousedown', () => undefined, { preventDefault: true })
    .children(
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs' }))
        .attrs({
          type: 'button',
          'aria-label': refused
            ? 'The message has no room for this citation'
            : 'Cite terminal selection in composer',
          'aria-keyshortcuts': 'Alt+Shift+C',
        })
        .disabled(refused)
        .onMount(PressCite())
        .on('click', clicked)
        .children(icon(h, 'quote'), label),
    )
}
