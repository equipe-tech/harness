import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { ReturnFocus } from '#components/ReturnFocus'

const MeasureClip = Mount.makeStream('MeasureClip', {}, (content: HTMLElement) =>
  Stream.callback<boolean>((queue) =>
    Effect.gen(function* () {
      const clip = content.parentElement

      if (clip === null || typeof ResizeObserver === 'undefined') {
        return
      }

      const limit = Number.parseFloat(getComputedStyle(clip).getPropertyValue('--clip-height'))

      const observer = new ResizeObserver(() =>
        Queue.offerUnsafe(queue, content.getBoundingClientRect().height > limit),
      )

      observer.observe(content)

      yield* Effect.addFinalizer(() => Effect.sync(() => observer.disconnect()))
    }),
  ).pipe(Stream.changes),
)

const ClippedContentMessage = UiSchema.TaggedEnum({
  MeasuredClip: { overflowing: Schema.Boolean },
  ToggledClip: {},
})

export const ClippedContent = Html.component({
  name: 'ClippedContent',
  slots: ['content'],
  props: Schema.Struct({}),
  model: Schema.Struct({ overflowing: Schema.Boolean, expanded: Schema.Boolean }),
  message: ClippedContentMessage,
}).make({
  init: () => ({ overflowing: false, expanded: false }),
  update: {
    MeasuredClip: ($, { overflowing }) => $.evolve({ overflowing }),
    ToggledClip: ($) => $.evolve({ expanded: (expanded) => !expanded }),
  },
  view: (h, { overflowing, expanded }) =>
    h.div.class('clipped').children(
      h.div
        .class('clipped-window')
        .attrs({
          'data-expanded': expanded ? '' : undefined,
          'data-overflowing': overflowing ? '' : undefined,
        })
        .children(
          h.div
            .onMount(
              MeasureClip().pipe(
                Mount.map((overflows) =>
                  ClippedContentMessage.MeasuredClip({ overflowing: overflows }),
                ),
              ),
            )
            .children(h.slots.content),
        ),
      overflowing &&
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attrs({ type: 'button', 'aria-expanded': `${expanded}` })
          .onMount(ReturnFocus({ container: '.worker-panel', target: '[data-worker-overview]' }))
          .on('click', ClippedContentMessage.ToggledClip())
          .children(expanded ? 'Show less' : 'Show more'),
    ),
})
