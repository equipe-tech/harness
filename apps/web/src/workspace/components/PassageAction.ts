import { AssistantCitation, citationTextLimit } from '@harness/contracts/assistant-citation'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Queue, Schema, Stream } from 'effect'
import { Command, Component, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import type { CommentSource } from '../citation-comment-source.ts'
import { citeInField } from '../citation-field.ts'
import { capturedReply, citedSource } from '../citation-selection.ts'
import { passagePlace } from '../passage-place.ts'
import { observeSelectionActions } from '../passage-selection.ts'
import { isElement } from '../reference-drag.ts'
import { toolbarPlace, toolbarWidth } from '../selection-placement.ts'

const Box = Schema.Struct({
  left: Schema.Finite,
  top: Schema.Finite,
  right: Schema.Finite,
  bottom: Schema.Finite,
})

export const ToolbarPlace = Schema.Struct({
  bounds: Box,
  selection: Box,
  anchorLeft: Schema.Finite,
  releaseX: Schema.NullOr(Schema.Finite),
  touchClearance: Schema.Finite,
})

const Passage = Schema.Struct({ citation: Schema.NullOr(AssistantCitation), place: ToolbarPlace })

const Clicked = Schema.NullOr(Schema.Struct({ x: Schema.Finite, y: Schema.Finite }))

const PassageActionMessage = UiSchema.TaggedEnum({
  ChangedPassage: { passage: Schema.NullOr(Passage) },
  ClickedCite: { clicked: Clicked },
  RefusedCitation: {},
  ClickedAsk: {},
})

export const toolbarClass = 'passage-action'

const paintPlace = (
  toolbar: HTMLElement,
  { place }: { readonly place: typeof ToolbarPlace.Type },
) => {
  if (!('offsetWidth' in toolbar)) {
    return
  }

  toolbar.style.left = '0px'

  toolbar.style.maxWidth = `${toolbarWidth(place.bounds)}px`

  const { left, top } = toolbarPlace(place, {
    width: toolbar.offsetWidth,
    height: toolbar.offsetHeight,
  })

  toolbar.style.left = `${left}px`

  toolbar.style.top = `${top}px`
}

export const PlaceToolbar = Mount.make(
  'PlacePassageToolbar',
  { args: { place: ToolbarPlace, label: Schema.String }, paint: paintPlace },
  (toolbar: HTMLElement, _initial, changes) =>
    Stream.runForEach(changes, (args) => Effect.sync(() => paintPlace(toolbar, args))).pipe(
      Effect.as(Component.noop),
    ),
)

export const citesSelection = ({ code, altKey, shiftKey, ctrlKey, metaKey }: KeyboardEvent) =>
  code === 'KeyC' && altKey && shiftKey && !ctrlKey && !metaKey

const entersToolbar = ({ key, altKey, shiftKey, ctrlKey, metaKey }: KeyboardEvent) =>
  key === 'Tab' && !altKey && !shiftKey && !ctrlKey && !metaKey

export const pressToolbar = (toolbar: HTMLElement, event: KeyboardEvent) => {
  if (event.isComposing || event.defaultPrevented) {
    return
  }

  const cites = citesSelection(event)

  if (!cites && (!entersToolbar(event) || toolbar.contains(toolbar.ownerDocument.activeElement))) {
    return
  }

  const button = toolbar.querySelector<HTMLButtonElement>(
    cites ? 'button[data-cite]:enabled' : 'button:enabled',
  )

  if (button === null) {
    return
  }

  event.preventDefault()

  event.stopPropagation()

  if (cites) {
    button.click()
  } else {
    button.focus({ preventScroll: true })
  }
}

const touchesText = (sheet: Element, target: EventTarget | null) =>
  isElement(target) &&
  !target.closest('a, button, img, [role="button"], textarea, input, [contenteditable]') &&
  capturedReply(sheet, target.ownerDocument.getSelection())?.source.contains(target) === true

const FollowPassage = Mount.makeStream(
  'FollowPassage',
  { args: { thread: ThreadId } },
  (host: HTMLElement, { thread }) =>
    Stream.callback<typeof Passage.Type | null>((queue) => {
      const hide = () => {
        Queue.offerUnsafe(queue, null)
      }

      return Effect.gen(function* () {
        const sheet = 'parentElement' in host ? host.parentElement : null

        if (sheet === null || typeof ResizeObserver === 'undefined') {
          return
        }

        const document = host.ownerDocument
        const listening = new AbortController()
        const { signal } = listening
        const toolbar = () => host.querySelector<HTMLElement>(`.${toolbarClass}`)

        const show = (releaseX: number | null, touchClearance: number) => {
          const captured = capturedReply(sheet, document.getSelection())
          const place = captured && passagePlace(sheet, captured, releaseX, touchClearance)

          if (!captured || !place) {
            hide()

            return
          }

          const { selector, reply } = captured

          Queue.offerUnsafe(queue, {
            citation:
              selector.text.length > citationTextLimit ? null : { thread, reply, ...selector },
            place,
          })
        }

        const actions = observeSelectionActions(
          {
            element: sheet,
            actions: toolbar,
            touchable: (target) => touchesText(sheet, target),
            selected: show,
            dismissed: hide,
          },
          signal,
        )

        document.addEventListener(
          'keydown',
          (event) => {
            const shown = toolbar()

            if (shown !== null) {
              pressToolbar(shown, event)
            }
          },
          { capture: true, signal },
        )

        const resizes = new ResizeObserver(actions.refresh)

        for (const area of sheet.querySelectorAll(':scope > :is(.timeline, .composer-area)')) {
          resizes.observe(area)
        }

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            resizes.disconnect()

            listening.abort()
          }),
        )
      })
    }),
)

const commentPassage = (
  timeline: HTMLElement | undefined,
  citation: AssistantCitation,
  clicked: typeof Clicked.Type,
): CommentSource | undefined => {
  const captured =
    timeline?.parentElement && capturedReply(timeline.parentElement, document.getSelection())

  const found =
    timeline && captured?.reply === citation.reply && captured.selector.text === citation.text
      ? { source: captured.source, range: captured.range.cloneRange(), timeline }
      : citedSource(document, citation)

  if (found === undefined || clicked === null) {
    return found
  }

  const { left, top } = found.source.getBoundingClientRect()

  return { ...found, clickedAt: { x: clicked.x - left, y: clicked.y - top } }
}

const CiteInComposer = Command.make(
  'CiteInComposer',
  { args: { citation: AssistantCitation, clicked: Clicked } },
  ({ citation, clicked }) =>
    Effect.sync(() => {
      const timeline = [...document.querySelectorAll<HTMLElement>('.timeline')].find(
        ({ dataset }) => dataset['thread'] === citation.thread,
      )

      const field = timeline?.parentElement?.querySelector<HTMLElement>(
        ':scope > .composer-area message-field',
      )

      if (!field || !citeInField(field, citation, commentPassage(timeline, citation, clicked))) {
        return PassageActionMessage.RefusedCitation()
      }

      document.getSelection()?.removeAllRanges()

      return PassageActionMessage.ChangedPassage({ passage: null })
    }),
)

const ClearSelection = Command.make('ClearCitedSelection', {}, () =>
  Effect.sync(() => {
    document.getSelection()?.removeAllRanges()

    return Component.noop
  }),
)

const citeFace = (long: boolean, refused: boolean) => {
  if (long) {
    return { text: 'Shorten selection', label: 'Selection is too long to cite' }
  }

  return refused
    ? { text: 'Cannot add citation', label: 'The message has no room for this citation' }
    : { text: 'Cite', label: 'Cite selection in composer' }
}

export const PassageAction = Html.component({
  name: 'PassageAction',
  props: Schema.Struct({ thread: ThreadId, cites: Schema.Boolean, asks: Schema.Boolean }),
  model: Schema.Struct({ passage: Schema.NullOr(Passage), refused: Schema.Boolean }),
  message: PassageActionMessage,
  events: UiSchema.TaggedEnum({ Asked: { thread: ThreadId, citation: AssistantCitation } }),
}).make({
  init: () => ({ passage: null, refused: false }),
  update: {
    ChangedPassage: ($, { passage }) =>
      passage === null && $.model.passage === null
        ? $.model
        : $.evolve({ passage: () => passage, refused: false }),
    ClickedCite: ($, { clicked }) => {
      const citation = $.model.passage?.citation

      return citation ? $.run(CiteInComposer.make({ citation, clicked })) : $.model
    },
    RefusedCitation: ($) => $.evolve({ refused: true }),
    ClickedAsk: ($) => {
      const citation = $.model.passage?.citation

      return citation
        ? $.evolve({ passage: null })
            .run(ClearSelection.make())
            .emit({ _tag: 'Asked', thread: $.props.thread, citation })
        : $.model
    },
  },
  view: (h, { passage, refused }) => {
    const { thread, cites, asks } = h.props
    const long = passage?.citation === null
    const face = citeFace(long, refused)
    const look = buttonClass({ variant: 'ghost', size: 'xs' })

    return h.div
      .class('passage-actions')
      .onMount(
        FollowPassage({ thread }).pipe(
          Mount.map((next) => PassageActionMessage.ChangedPassage({ passage: next })),
        ),
      )
      .children(
        passage !== null &&
          (cites || asks) &&
          h.div
            .key('shown')
            .class(toolbarClass)
            .attrs({ role: 'toolbar', 'aria-label': 'Selection actions', tabindex: '-1' })
            .onMount(PlaceToolbar({ place: passage.place, label: face.text }))
            .on('pointerdown', () => undefined, { preventDefault: true })
            .on('mousedown', () => undefined, { preventDefault: true })
            .children(
              cites &&
                h.button
                  .key('cite')
                  .class(look)
                  .attrs({
                    type: 'button',
                    'data-cite': '',
                    'aria-label': face.label,
                    'aria-keyshortcuts': 'Alt+Shift+C',
                  })
                  .disabled(long || refused)
                  .on('click', ({ x, y, clickCount, pointerType }) =>
                    PassageActionMessage.ClickedCite({
                      clicked: clickCount === 0 || pointerType === 'touch' ? null : { x, y },
                    }),
                  )
                  .children(icon(h, 'quote'), face.text),
              asks &&
                h.button
                  .key('ask')
                  .class(look)
                  .attr('type', 'button')
                  .disabled(long)
                  .on('click', PassageActionMessage.ClickedAsk())
                  .children(icon(h, 'thought'), 'Ask in side chat'),
            ),
      )
  },
})
