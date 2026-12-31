import { test } from 'bun:test'

import { Effect, Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { threadOptions } from './ThreadOptions.ts'

const Options = Html.component({
  name: 'ThreadOptionsPlay',
  props: Schema.Struct({ archived: Schema.Boolean, archiveDisabled: Schema.Boolean }),
  model: Schema.Struct({ open: Schema.Boolean, picked: Schema.String }),
  message: Schema.Literals(['Opened', 'Closed', 'Archive', 'Unarchive', 'Delete']),
}).make({
  init: () => ({ open: false, picked: 'None' }),
  update: ($, message) =>
    message === 'Opened' || message === 'Closed'
      ? $.evolve({ open: message === 'Opened' })
      : $.evolve({ picked: message }),
  view: (h, { open, picked }) =>
    h.main.children(
      threadOptions(h, {
        ...h.props,
        open,
        busy: false,
        changedOpen: (next) => (next ? 'Opened' : 'Closed'),
        archive: 'Archive',
        unarchive: 'Unarchive',
        remove: 'Delete',
      }),
      h.output.children(picked),
    ),
})

const openMenu = (props: typeof Options.props.Type) =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Options, props)

    yield* play.click(HtmlLocator.role('button', { name: 'Thread options' }))

    return play
  })

test.each([
  { key: 'a', archived: false, archiveDisabled: false, picked: 'Archive' },
  { key: 'U', archived: true, archiveDisabled: false, picked: 'Unarchive' },
  { key: 'd', archived: false, archiveDisabled: false, picked: 'Delete' },
  { key: 'a', archived: false, archiveDisabled: true, picked: 'None' },
])('pressing $key in the open menu picks $picked', async ({ key, picked, ...props }) => {
  await Effect.gen(function* () {
    const play = yield* openMenu(props)

    yield* play.keydown(HtmlLocator.role('menu'), key)

    yield* play.expect(HtmlLocator.role('status')).toHaveText(picked)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})

test('leaves a shortcut with a modifier to the browser', async () => {
  await Effect.gen(function* () {
    const play = yield* openMenu({ archived: false, archiveDisabled: false })

    yield* play.keydown(HtmlLocator.role('menu'), 'd', { ctrl: true })

    yield* play.expectIgnored()
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})
