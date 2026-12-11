import { test } from 'bun:test'

import { Effect } from 'effect'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { ThreadUsage } from './ThreadUsage.ts'

test('opens the context meter to show estimated tokens against the compaction window', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ThreadUsage, {
      running: true,
      meters: { context: 14, contextSize: { tokens: 28_000, window: 200_000 } },
    })

    yield* play.click(HtmlLocator.role('button', { name: /Context/u }))

    yield* play.expect(Locator.text('28k / 200k')).toExist()
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})
