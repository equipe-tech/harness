import { Effect, Schema } from 'effect'
import { Component, Mount } from 'effect/ui'
import { Html } from 'effect/ui/html'

const ReturnRangeFocus = Mount.make('ReturnRangeFocus', {}, (range: HTMLButtonElement) =>
  Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (range.ownerDocument.activeElement === range) {
        range.closest('.work')?.querySelector<HTMLButtonElement>('.work-summary')?.focus({
          preventScroll: true,
        })
      }
    }),
  ).pipe(Effect.as(Component.noop)),
)

export const WorkRangeControl = Html.component({
  name: 'WorkRangeControl',
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: {},
  parts: (p) => ({
    button: p.part('button', (button, steps: string, full: boolean) =>
      button
        .class('work-range')
        .attrs({ type: 'button', 'aria-controls': steps, 'aria-expanded': `${full}` })
        .onMount(ReturnRangeFocus()),
    ),
  }),
})
