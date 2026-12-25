import { Effect, Layer, Schema } from 'effect'
import { BrowserHost, Html } from 'effect/ui/html'

import { ClippedContent } from './ClippedContent.ts'

const Fixture = Html.component({
  name: 'ClippedContentFixture',
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    ClippedContent(h, {
      key: 'description',
      props: {},
      slots: { content: h.div.class('tall').children(h.p.id('end').children('Last line')) },
    }),
})

BrowserHost.mount(Fixture, {}, document.body).pipe(Layer.launch, Effect.runFork)
