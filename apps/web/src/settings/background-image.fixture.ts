import { Effect } from 'effect'
import { Base64 } from 'effect/encoding'
import { KeyValueStore } from 'effect/persistence'

import { loadBackgroundImage, SaveBackgroundImage } from './background-image.ts'

const asText = (blob: Blob) => Effect.promise(async () => (await blob.bytes()).toHex())

Effect.gen(function* () {
  const canvas = new OffscreenCanvas(3, 3)

  canvas.getContext('2d')?.fillRect(0, 0, 1, 1)

  const png = yield* Effect.promise(() => canvas.convertToBlob())
  const file = new File([png], 'céu; mar, 1.png', { type: 'image/png' })

  const saved = yield* SaveBackgroundImage.make({ file }).effect.pipe(
    Effect.provide(SaveBackgroundImage.layer),
  )

  const store = yield* KeyValueStore.KeyValueStore
  const record = yield* store.get('harness/background-image')
  const restored = yield* loadBackgroundImage

  const decoded = yield* Effect.promise(async () => {
    const bitmap = await createImageBitmap(await (await fetch(record ?? '')).blob())

    const size = [bitmap.width, bitmap.height]

    bitmap.close()

    return size
  })

  const key = 'harness/background-image'
  const before = new File([png], 'old.png', { type: 'image/png' })
  const replacement = new File([png], 'new.png', { type: 'image/png' })

  const original = yield* SaveBackgroundImage.make({ file: before }).effect.pipe(
    Effect.provide(SaveBackgroundImage.layer),
  )

  const failure = yield* SaveBackgroundImage.make({ file: replacement }).effect.pipe(
    Effect.provide(SaveBackgroundImage.layer),
    Effect.provideService(KeyValueStore.KeyValueStore, {
      ...store,
      set: (name, value) =>
        name === key
          ? Effect.fail(new KeyValueStore.KeyValueStoreError({ method: 'set', message: 'Full' }))
          : store.set(name, value),
    }),
    Effect.flip,
  )

  const prior = yield* loadBackgroundImage
  const bytes = yield* Effect.promise(() => original.bytes())

  yield* store.remove(key)

  yield* store.set(key, 'data:image/jpeg;base64,' + Base64.encode(bytes))

  const legacy = yield* loadBackgroundImage

  const result = {
    decoded,
    failure,
    kept: prior?.name,
    sameBytes: prior && (yield* asText(prior)) === bytes.toHex(),
    legacyName: legacy?.name,
    name: restored?.name,
    type: restored?.type,
    legacy: record?.startsWith('data:image/jpeg;base64,'),
    saved: yield* asText(saved),
    restored: restored && (yield* asText(restored)),
  }

  document.body.dataset['wallpaper'] = JSON.stringify(result)
}).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.runFork)
