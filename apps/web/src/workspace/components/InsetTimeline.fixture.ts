import { InputId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { pendingBubble } from '../workspace-notice.ts'
import { InsetTimeline } from './InsetTimeline.ts'

const Message = UiSchema.TaggedEnum({ SubmittedDraft: {} })

const Fixture = Html.component({
  name: 'InsetTimelineFixture',
  model: Schema.Struct({ pending: Schema.NullOr(InputId) }),
  message: Message,
}).make({
  init: () => ({ pending: null }),
  update: {
    SubmittedDraft: () => ({ pending: InputId.make('sending') }),
  },
  view: (h, { pending }) =>
    h.main.children(
      h.section
        .class('timeline')
        .children(
          h.div.class('history').children('Earlier turns'),
          pending !== null && pendingBubble(h, 'New message'),
        ),
      h.section
        .class('composer-area')
        .onMount(InsetTimeline({ pending }))
        .children(h.button.on('click', () => Message.SubmittedDraft()).children('Send')),
    ),
})

Effect.gen(function* () {
  yield* BrowserHost.mountEffect(Fixture, {}, document.body)

  yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
