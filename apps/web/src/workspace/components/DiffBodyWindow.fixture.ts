import { Effect, Schema } from 'effect'
import { BrowserHost, Html } from 'effect/ui/html'

import { DiffBodyWindow } from './DiffBodyWindow.ts'

const files = Array.from({ length: 30 }, (_, index) => index)

const Files = Html.component({
  name: 'Files',
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.div.class('diff-scroll').children(
      files.map((index) =>
        DiffBodyWindow(h, {
          key: String(index),
          props: { size: 500, eager: index < 2, retained: index === 1 },
          view: ({ body, resting }) =>
            body(h.div.class('diff-body')).children(
              !resting && h.input.class('content').attr('aria-label', String(index)),
            ),
        }),
      ),
    ),
})

Effect.gen(function* () {
  yield* BrowserHost.mountEffect(Files, {}, document.body)

  yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
