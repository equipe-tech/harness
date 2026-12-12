import { Schema } from 'effect'
import { Html } from 'effect/ui/html'

import { ReturnFocus } from '#components/ReturnFocus'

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
        .onMount(ReturnFocus({ container: '.work', target: '.work-summary' })),
    ),
  }),
})
