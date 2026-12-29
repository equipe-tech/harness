import { Effect, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { Trigger } from '../composer-trigger.ts'
import { composerDrawer, openDrawer } from './ComposerDrawer.ts'

const Message = UiSchema.TaggedEnum({ Picked: {} })

const picked = Message.Picked()

const content = {
  empty: '',
  groups: [
    {
      label: 'Threads',
      rows: [
        {
          key: 'short-description',
          label: 'Plan the release of the billing service and its invoices',
          description: 'Idle',
          picked,
        },
        {
          key: 'long-name',
          label: 'Plan the release of the billing service '.repeat(4),
          description: 'Idle · Payments and invoices',
          aside: '12h ago',
          picked,
        },
        {
          key: 'long-description',
          label: 'testing',
          description: 'Decide whether a change needs a test and choose its layer. '.repeat(4),
          picked,
        },
      ],
    },
  ],
}

const drawer = openDrawer(
  Trigger.Open({ character: '@', start: 0, query: '', active: null }),
  { '@': () => content, '/': () => content, $: () => content },
  () => ({ clicked: (choice) => choice, highlighted: () => picked, closed: picked }),
)

const Fixture = Html.component({
  name: 'ComposerDrawerFitFixture',
  model: Schema.Struct({}),
  message: Message,
}).make({
  init: () => ({}),
  update: { Picked: ($) => $.model },
  view: (h) => h.form.class('composer').children(drawer && composerDrawer(h, drawer)),
})

BrowserHost.mountEffect(Fixture, {}, document.body).pipe(
  Effect.andThen(Effect.never),
  Effect.scoped,
  Effect.runFork,
)
