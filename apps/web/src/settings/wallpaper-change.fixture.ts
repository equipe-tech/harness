import { Deferred, Effect } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { BrowserHost } from 'effect/ui/html'

import { loadBackgroundImage } from './background-image.ts'
import { AppearancePage } from './components/AppearancePage.ts'
import { defaultPreferences } from './preferences.ts'

const bytes = (blob: Blob) => Effect.promise(async () => (await blob.bytes()).toHex())

Effect.gen(function* () {
  const store = yield* KeyValueStore.KeyValueStore
  const release = yield* Deferred.make<void>()
  const settled = yield* Deferred.make<void>()
  let first = true
  let displayed: Blob | null = null

  const storage: KeyValueStore.KeyValueStore = {
    ...store,
    set: (key, value) => {
      if (key === 'harness/background-image-name' && document.body.hasAttribute('data-full')) {
        return Effect.fail(new KeyValueStore.KeyValueStoreError({ method: 'set', message: 'Full' }))
      }

      if (first && key === 'harness/background-image') {
        first = false

        return Effect.gen(function* () {
          document.body.dataset['paused'] = 'true'

          yield* Deferred.await(release)

          yield* store.set(key, value)
        }).pipe(Effect.ensuring(Deferred.succeed(settled, undefined)))
      }

      return store.set(key, value)
    },
  }

  const preferences = defaultPreferences

  const root = yield* BrowserHost.mountEffect(
    AppearancePage,
    { preferences, image: null },
    document.body,
    {
      onEmit: (event) => {
        if (event._tag === 'ChangedImage') {
          displayed = event.image

          root.setProps({ preferences, image: displayed })
        }
      },
    },
  ).pipe(Effect.provideService(KeyValueStore.KeyValueStore, storage))

  yield* Effect.callback<void>((resume) => {
    document.addEventListener('release', () => resume(Effect.void), { once: true })
  })

  yield* Deferred.succeed(release, undefined)

  if (!document.body.hasAttribute('data-full')) {
    yield* Deferred.await(settled)
  }

  const loaded = yield* loadBackgroundImage

  document.body.dataset['readback'] = JSON.stringify({
    restored: loaded?.name ?? null,
    matches: displayed && loaded && (yield* bytes(displayed)) === (yield* bytes(loaded)),
  })

  yield* Effect.never
}).pipe(Effect.scoped, Effect.provide(KeyValueStore.layerMemory), Effect.runFork)
