import { Effect, Layer, Schema } from 'effect'
import { BrowserHost, Html } from 'effect/ui/html'

import { FlowFigure } from './FlowFigure.ts'

const step = (label: string, key = false) => ({ label, key, repeated: false })

const rows = [
  {
    start: 0,
    branched: false,
    cells: [step('Request'), step('First token', true), step('Reply')],
  },
  { start: 1, branched: true, cells: [step('Drop'), step('Run failed')] },
]

const Reply = Html.component({
  name: 'Reply',
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    h.main.children(
      FlowFigure(h, {
        key: 'flow',
        props: { rows, title: 'Reply path' },
        slots: { heading: undefined },
      }),
    ),
})

BrowserHost.mount(Reply, {}, document.body).pipe(Layer.launch, Effect.runFork)
