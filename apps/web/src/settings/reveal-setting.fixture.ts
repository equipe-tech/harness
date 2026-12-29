import { Effect, Schema, Stream } from 'effect'
import { Component, Mount, Subscription, UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { RevealSetting } from './reveal-setting.ts'

const Message = UiSchema.TaggedEnum({ LoadedSetting: {} })

const ReportWatching = Mount.make('ReportWatching', {}, (element: HTMLElement) =>
  Effect.sync(() => {
    element.ownerDocument.body.dataset['watching'] = 'true'

    return Component.noop
  }),
)

const Sheet = Html.component({
  name: 'Sheet',
  model: Schema.Struct({ loaded: Schema.Boolean }),
  message: Message,
}).make({
  init: () => ({ loaded: false }),
  update: { LoadedSetting: ($) => $.evolve({ loaded: true }) },
  subscriptions: () => [
    Subscription.make(
      'load',
      Stream.map(Stream.fromEventListener(document, 'load-setting'), () => Message.LoadedSetting()),
    ),
  ],
  view: (h, { loaded }) =>
    h.main
      .class('settings-sheet')
      .children(
        h.div.class('filler'),
        loaded &&
          h.div
            .class('settings-row')
            .children(
              h.span.attr('id', 'late-setting').children('Late setting'),
              h.button.attr('type', 'button').children('Change'),
            ),
        h.div.class('filler'),
        h.span.attr('hidden', '').onMount(RevealSetting({ target: 'late-setting' })),
        h.span.attr('hidden', '').onMount(ReportWatching()),
      ),
})

BrowserHost.mountEffect(Sheet, {}, document.body).pipe(
  Effect.andThen(Effect.never),
  Effect.scoped,
  Effect.runFork,
)
