import { Effect, Layer, Schema } from 'effect'
import { BrowserHost, Html } from 'effect/ui/html'

import { RevealReply } from './reply-reveal.ts'

const Reply = Html.component({
  name: 'Reply',
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    h.div
      .class('markdown')
      .onMount(RevealReply())
      .children(
        h.p.children(
          'The invoice total now rounds once, after tax, ',
          h.strong.children('so multi-line orders no longer drift by a cent. '),
          'A backfill recalculates the unpaid invoices from before the fix.',
        ),
      ),
})

const recordHidden = () => {
  if ((CSS.highlights.get('reply-hidden')?.size ?? 0) > 0) {
    document.body.dataset['hidden'] = ''
  } else {
    requestAnimationFrame(recordHidden)
  }
}

requestAnimationFrame(recordHidden)

BrowserHost.mount(Reply, {}, document.body).pipe(Layer.launch, Effect.runFork)
