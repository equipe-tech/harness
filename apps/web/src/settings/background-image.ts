import { Data, Effect, Equal, Result, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import { KeyValueStore } from 'effect/persistence'
import { Command } from 'effect/ui'
import { HtmlFiles } from 'effect/ui/html'

export const BackgroundImageFailure = Schema.Literals([
  'Unreadable',
  'TooLarge',
  'Unstorable',
  'RemovalFailed',
])

export type BackgroundImageFailure = typeof BackgroundImageFailure.Type

class BackgroundImageError extends Data.TaggedError('BackgroundImageError')<{
  readonly reason: BackgroundImageFailure
}> {}

const imageKey = 'harness/background-image'

const longestEdge = 2560

const maxBytes = 32 * 1024 * 1024

const maxPixels = 40_000_000

const quality = 0.85

const dataUrlPattern = /^data:(image\/[a-z+.-]+);base64,([A-Za-z0-9+/=]+)$/u

const imageBlob = (dataUrl: string) => {
  const match = dataUrlPattern.exec(dataUrl)

  if (match === null) {
    return null
  }

  const [, type = 'image/jpeg', encoded = ''] = match
  const bytes = Base64.decodeLenient(encoded)

  return Result.isSuccess(bytes)
    ? Equal.byReferenceUnsafe(new Blob([new Uint8Array(bytes.success)], { type }))
    : null
}

export const loadBackgroundImage = Effect.gen(function* () {
  const store = yield* KeyValueStore.KeyValueStore
  const dataUrl = yield* store.get(imageKey)

  return dataUrl === undefined ? null : imageBlob(dataUrl)
}).pipe(Effect.orElseSucceed(() => null))

const unreadable = () => new BackgroundImageError({ reason: 'Unreadable' })

const tooLarge = new BackgroundImageError({ reason: 'TooLarge' })

const imageSize = (file: File) =>
  Effect.acquireUseRelease(
    Effect.sync(() => URL.createObjectURL(file)),
    (url) =>
      Effect.callback<{ readonly width: number; readonly height: number }, BackgroundImageError>(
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
      return yield* tooLarge
    }

    const { width, height } = yield* imageSize(file)

    if (width * height > maxPixels) {
      return yield* tooLarge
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

const storedImage = (file: File) =>
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore
    const blob = yield* scaledImage(file)

    const dataUrl = yield* HtmlFiles.readAsDataUrl(blob).pipe(Effect.mapError(unreadable))

    yield* store
      .set(imageKey, dataUrl)
      .pipe(Effect.mapError(() => new BackgroundImageError({ reason: 'Unstorable' })))

    return blob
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
          storedImage(file).pipe(
            Effect.mapError(({ reason }) => reason),
            Effect.provideService(KeyValueStore.KeyValueStore, store),
          ),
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
      (store) => () => store.remove(imageKey).pipe(Effect.mapError(() => 'RemovalFailed' as const)),
    ),
  )
}
