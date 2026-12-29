import { test } from 'bun:test'

import { Deferred, Effect, Layer } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay, TestMediaQueries } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { RemoveBackgroundImage, SaveBackgroundImage } from '../background-image.ts'
import { defaultPreferences } from '../preferences.ts'
import { AppearancePageMessage, AppearancePageNoDeps } from './AppearancePage.ts'

const host = Layer.merge(TestHost.layer(), TestMediaQueries.layer)

test('a wallpaper can be replaced during a save but not during removal', async () => {
  await Effect.gen(function* () {
    const image = new Blob(['image'])
    const saved = yield* Deferred.make<Blob>()

    const page = AppearancePageNoDeps.pipe(
      Component.provide(
        Layer.mergeAll(
          SaveBackgroundImage.toLayer(Effect.succeed(() => Deferred.await(saved))),
          RemoveBackgroundImage.toLayer(Effect.succeed(() => Effect.never)),
        ),
      ),
    )

    const play = yield* HtmlPlay.make(page, { preferences: defaultPreferences, image })
    const picker = Locator.attr('aria-label', 'Change background')
    const remove = HtmlLocator.role('button', { name: 'Remove background' })

    play.root.send(AppearancePageMessage.ChoseImage({ files: [new File(['next'], 'next.png')] }))

    yield* play.expect(remove).toBeDisabled()

    yield* play.expect(picker).toBeDisabled(false)

    yield* Deferred.succeed(saved, image)

    yield* play.expect(remove).toBeDisabled(false)

    yield* play.click(remove)

    yield* play.expect(picker).toBeDisabled()
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})
