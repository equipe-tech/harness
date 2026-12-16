import { expect, test } from 'bun:test'

import { Effect, Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Toaster } from 'effect/ui/kit'
import { TestHost } from 'effect/ui/testing'

import { notificationToasts } from './NotificationToasts.ts'

const Notifications = Html.component({
  name: 'Notifications',
  model: Schema.Array(Schema.String),
  message: Schema.String,
}).make({
  init: () => [],
  update: ($, id) => [...$.model, id],
  view: (h) => notificationToasts(h, (id) => id),
})

test('routes only explicit actions to the matching notification even when titles match', async () => {
  await Effect.gen(function* () {
    const toaster = yield* Toaster
    const play = yield* HtmlPlay.make(Notifications, {})
    const click = (name: string) => play.click(HtmlLocator.role('button', { name }))
    const title = 'Import customers'

    yield* toaster.add({ id: 'other', title, type: 'error' })

    yield* click('Open thread')

    yield* click('Dismiss notification')

    yield* toaster.add({ id: 'billing', title, type: 'warning' })

    yield* toaster.add({ id: 'accounts', title, type: 'success' })

    yield* toaster.add({ id: 'quota', title: 'Usage reset', type: 'info' })

    yield* click('View questions')

    yield* click('View usage')

    yield* click('View result')

    expect(play.root.model()).toEqual(['other', 'billing', 'quota', 'accounts'])
  }).pipe(
    Effect.scoped,
    Effect.provide(Toaster.layer),
    Effect.provide(TestHost.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})
