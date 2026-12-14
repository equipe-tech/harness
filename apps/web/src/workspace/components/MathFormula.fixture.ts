import { Effect, Layer, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { MathFormula } from './MathFormula.ts'

const Message = UiSchema.TaggedEnum({ ChangedFormula: { tex: Schema.String } })

const Fixture = Html.component({
  name: 'MathFormulaFixture',
  model: Schema.Struct({ tex: Schema.String }),
  message: Message,
}).make({
  init: () => ({ tex: 'x^2' }),
  update: { ChangedFormula: ($, { tex }) => $.evolve({ tex }) },
  view: (h, { tex }) =>
    h.main.children(
      h.p.children(
        'A ',
        MathFormula(h, { key: 'inline', props: { tex, display: false, source: '$' + tex + '$' } }),
        '.',
      ),
      MathFormula(h, {
        key: 'display',
        props: { tex: String.raw`\frac{1}{2}`, display: true, source: String.raw`\[\frac{1}{2}\]` },
      }),
      h.input.on('input', ({ value }) => Message.ChangedFormula({ tex: value })),
    ),
})

BrowserHost.mount(Fixture, {}, document.body).pipe(Layer.launch, Effect.runFork)
