import { Effect, Equal, Hash, Option, Result, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import { KeyValueStore } from 'effect/persistence'
import { Command } from 'effect/ui'
import { HtmlFiles } from 'effect/ui/html'

import { withCompanionRecord, withStorageLock } from './storage-lock.ts'

export const BackgroundImageFailure = Schema.Literals([
  'Unreadable',
  'TooLarge',
  'Unstorable',
  'RemovalFailed',
])

export type BackgroundImageFailure = typeof BackgroundImageFailure.Type

const imageKey = 'harness/background-image'

const metadataKey = 'harness/background-image-name'

const metadata = (store: KeyValueStore.KeyValueStore) =>
  KeyValueStore.toSchemaStore(store, Schema.Struct({ image: Schema.Int, name: Schema.String }))

export const WallpaperOperation = Schema.Literals(['Idle', 'Saving', 'Removing'])

const longestEdge = 2560

const maxBytes = 32 * 1024 * 1024

const maxPixels = 40_000_000

const quality = 0.85

const decodeName = Schema.decodeOption(Schema.StringFromUriComponent)

const dataUrlPattern = /^data:(image\/[a-z+.-]+)(?:;name=([^;]*))?;base64,([A-Za-z0-9+/=]+)$/u

const imageBlob = (dataUrl: string, savedName?: string) => {
  const match = dataUrlPattern.exec(dataUrl)

  if (match === null) {
    return null
  }

  const [, type = 'image/jpeg', name = '', encoded = ''] = match
  const bytes = Base64.decodeLenient(encoded)

  if (Result.isFailure(bytes)) {
    return null
  }

  const filename = savedName ?? Option.getOrElse(decodeName(name), () => '')

  return Equal.byReferenceUnsafe(new File([new Uint8Array(bytes.success)], filename, { type }))
}

export const loadBackgroundImage = Effect.gen(function* () {
  const store = yield* KeyValueStore.KeyValueStore
  const dataUrl = yield* store.get(imageKey)

  if (dataUrl === undefined) {
    return null
  }

  const details = yield* metadata(store)
    .get(metadataKey)
    .pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    )

  return imageBlob(dataUrl, details?.image === Hash.string(dataUrl) ? details.name : undefined)
}).pipe(Effect.orElseSucceed(() => null))

const unreadable = () => 'Unreadable' as const

const imageSize = (file: File) =>
  Effect.acquireUseRelease(
    Effect.sync(() => URL.createObjectURL(file)),
    (url) =>
      Effect.callback<{ readonly width: number; readonly height: number }, 'Unreadable'>(
        (resume) => {
          const image = new Image()

          image.addEventListener('load', () =>
            resume(Effect.succeed({ width: image.naturalWidth, height: image.naturalHeight })),
          )

          image.addEventListener('error', () => resume(Effect.fail(unreadable())))

          image.src = url

          return Effect.sync(() => image.removeAttribute('src'))
        },
      ),
    (url) => Effect.sync(() => URL.revokeObjectURL(url)),
  )

const scaledImage = (file: File) =>
  Effect.gen(function* () {
    if (file.size > maxBytes) {
      return yield* Effect.fail('TooLarge' as const)
    }

    const { width, height } = yield* imageSize(file)

    if (width * height > maxPixels) {
      return yield* Effect.fail('TooLarge' as const)
    }

    const scale = Math.min(1, longestEdge / Math.max(width, height))
    const resizeWidth = Math.max(1, Math.round(width * scale))
    const resizeHeight = Math.max(1, Math.round(height * scale))

    return yield* Effect.tryPromise({
      try: async () => {
        const bitmap = await createImageBitmap(file, {
          resizeWidth,
          resizeHeight,
          resizeQuality: 'high',
        })

        const canvas = new OffscreenCanvas(resizeWidth, resizeHeight)

        canvas.getContext('2d')?.drawImage(bitmap, 0, 0)

        bitmap.close()

        return Equal.byReferenceUnsafe(await canvas.convertToBlob({ type: 'image/jpeg', quality }))
      },
      catch: unreadable,
    })
  })

const storedImage = (store: KeyValueStore.KeyValueStore, file: File) =>
  Effect.gen(function* () {
    const blob = yield* scaledImage(file)

    const dataUrl = yield* HtmlFiles.readAsDataUrl(blob).pipe(Effect.mapError(unreadable))

    yield* withCompanionRecord(
      store,
      metadataKey,
      metadata(store).set(metadataKey, { name: file.name, image: Hash.string(dataUrl) }),
      () => store.set(imageKey, dataUrl),
    ).pipe(
      withStorageLock(imageKey),
      Effect.mapError(() => 'Unstorable' as const),
    )

    return Equal.byReferenceUnsafe(new File([blob], file.name, { type: blob.type }))
  })

export class SaveBackgroundImage extends Command.Service<SaveBackgroundImage>()(
  'settings/SaveBackgroundImage',
  {
    args: { file: Schema.instanceOf(File) },
    success: Schema.instanceOf(Blob),
    error: BackgroundImageFailure,
    mode: 'switch',
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      KeyValueStore.KeyValueStore,
      (store) =>
        ({ file }) =>
          storedImage(store, file),
    ),
  )
}

export class RemoveBackgroundImage extends Command.Service<RemoveBackgroundImage>()(
  'settings/RemoveBackgroundImage',
  { error: Schema.Literal('RemovalFailed') },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      KeyValueStore.KeyValueStore,
      (store) => () =>
        withCompanionRecord(store, metadataKey, store.remove(metadataKey), () =>
          store.remove(imageKey),
        ).pipe(
          withStorageLock(imageKey),
          Effect.mapError(() => 'RemovalFailed' as const),
        ),
    ),
  )
}
