import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import { loadBackgroundImage, SaveBackgroundImage } from './background-image.ts'

const asText = (blob: Blob) => Effect.promise(async () => (await blob.bytes()).toHex())

Effect.gen(function* () {
  const canvas = new OffscreenCanvas(3, 3)

  canvas.getContext('2d')?.fillRect(0, 0, 1, 1)

  const png = yield* Effect.promise(() => canvas.convertToBlob())
  const file = new File([png], 'céu; mar, 1.png', { type: 'image/png' })
  const saved = yield* SaveBackgroundImage.make({ file }).effect
  const store = yield* KeyValueStore.KeyValueStore
  const record = yield* store.get('harness/background-image')
  const restored = yield* loadBackgroundImage

  const result = {
    name: restored?.name,
    type: restored?.type,
    legacy: record?.startsWith('data:image/jpeg;base64,'),
    saved: yield* asText(saved),
    restored: restored && (yield* asText(restored)),
  }

  document.body.dataset['wallpaper'] = JSON.stringify(result)
}).pipe(
  Effect.provide(SaveBackgroundImage.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
  Effect.runFork,
)
