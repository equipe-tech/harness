import { ThreadId } from '@harness/contracts/ids'
import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { styleVariables } from '#components/StyleVariables'

import { quotedPassage } from '../quoted-passage.ts'

const PassagePlace = styleVariables('PassagePlace')

const Passage = Schema.Struct({
  text: Schema.String,
  left: Schema.Finite,
  width: Schema.Finite,
  inset: Schema.Finite,
  top: Schema.Finite,
})

const PassageActionMessage = UiSchema.TaggedEnum({
  ChangedPassage: { passage: Schema.NullOr(Passage) },
  ClickedAsk: {},
})

const messageOf = (node: Node | null) =>
  node?.parentElement?.closest('.sheet > .timeline .message-assistant') ?? null

const passageTop = (selected: DOMRect, end: DOMRect, ceiling: number, floor: number) => {
  const style = getComputedStyle(document.documentElement)
  const gap = Number.parseFloat(style.getPropertyValue('--space-1'))
  const height = Number.parseFloat(style.getPropertyValue('--control-height-xs'))
  const below = end.bottom + gap
  const above = selected.top - height - gap
  const lowest = floor - height - gap

  if (below <= lowest) {
    return below
  }

  return above >= ceiling + gap ? above : lowest
}

const placedPassage = (message: Element, range: Range) => {
  const timeline = message.closest('.timeline')
  const sheet = timeline?.parentElement

  if (!timeline || !sheet) {
    return undefined
  }

  const visible = timeline.getBoundingClientRect()
  const origin = sheet.getBoundingClientRect()
  const composer = sheet.querySelector(':scope > .composer-area')?.getBoundingClientRect()
  const floor = composer?.top ?? visible.bottom
  const selected = range.getBoundingClientRect()

  if (selected.bottom <= visible.top || selected.top >= floor) {
    return undefined
  }

  const end = [...range.getClientRects()].findLast(({ width }) => width > 0) ?? selected

  return {
    left: visible.left - origin.left,
    width: visible.width,
    inset: Math.max(0, end.right - visible.left),
    top: passageTop(selected, end, visible.top, floor) - origin.top,
  }
}

const selectedPassage = (): typeof Passage.Type | null => {
  const selection = document.getSelection()

  if (!selection || selection.isCollapsed) {
    return null
  }

  const message = messageOf(selection.anchorNode)
  const text = selection.toString()

  if (
    message === null ||
    message !== messageOf(selection.focusNode) ||
    quotedPassage(text) === undefined
  ) {
    return null
  }

  const place = placedPassage(message, selection.getRangeAt(0))

  return place ? { text, ...place } : null
}

const passageChanges = Stream.suspend(() =>
  typeof document === 'undefined'
    ? Stream.empty
    : Stream.mergeAll(
        [
          Stream.fromEventListener(document, 'selectionchange'),
          Stream.fromEventListener(document, 'scroll', { capture: true, passive: true }),
          Stream.succeed('started'),
        ],
        { concurrency: 'unbounded' },
      ).pipe(Stream.map(selectedPassage)),
)

const FollowResizes = Mount.makeStream('FollowPassageResizes', {}, (button: HTMLElement) =>
  Stream.callback<typeof Passage.Type | null>((queue) =>
    Effect.gen(function* () {
      const sheet = button.closest('.sheet')

      if (sheet === null || typeof ResizeObserver === 'undefined') {
        return
      }

      const observer = new ResizeObserver(() => Queue.offerUnsafe(queue, selectedPassage()))

      for (const area of sheet.querySelectorAll(':scope > :is(.timeline, .composer-area)')) {
        observer.observe(area)
      }

      yield* Effect.addFinalizer(() => Effect.sync(() => observer.disconnect()))
    }),
  ),
)

export const PassageAction = Html.component({
  name: 'PassageAction',
  props: Schema.Struct({ thread: ThreadId }),
  model: Schema.Struct({ passage: Schema.NullOr(Passage) }),
  message: PassageActionMessage,
  events: UiSchema.TaggedEnum({ Asked: { thread: ThreadId, passage: Schema.String } }),
}).make({
  init: () => ({ passage: null }),
  update: {
    ChangedPassage: ($, { passage }) =>
      passage === null && $.model.passage === null ? $.model : $.evolve({ passage: () => passage }),
    ClickedAsk: ($) =>
      $.model.passage === null
        ? $.model
        : $.evolve({ passage: null }).emit({
            _tag: 'Asked',
            thread: $.props.thread,
            passage: $.model.passage.text,
          }),
  },
  subscriptions: () => [
    Subscription.make(
      'passage',
      Stream.map(passageChanges, (passage) => PassageActionMessage.ChangedPassage({ passage })),
    ),
  ],
  view: (h, { passage }) =>
    passage === null
      ? h.div.class('passage-action').attr('hidden', '')
      : h.div
          .key('shown')
          .class('passage-action')
          .onMount(
            PassagePlace({
              variables: {
                '--passage-left': `${passage.left}px`,
                '--passage-width': `${passage.width}px`,
                '--passage-inset': `${passage.inset}px`,
                '--passage-top': `${passage.top}px`,
              },
            }),
          )
          .children(
            h.button
              .class(buttonClass({ variant: 'secondary', size: 'xs' }))
              .attr('type', 'button')
              .onMount(
                FollowResizes().pipe(
                  Mount.map((resized) => PassageActionMessage.ChangedPassage({ passage: resized })),
                ),
              )
              .on('mousedown', () => undefined, { preventDefault: true })
              .on('click', PassageActionMessage.ClickedAsk())
              .children(icon(h, 'thought'), 'Ask in side chat'),
          ),
})
