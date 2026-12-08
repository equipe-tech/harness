import { Data, Effect, Schema } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Command } from 'effect/ui'
import { HtmlFiles } from 'effect/ui/html'

export const BackgroundImageFailure = Schema.Literals(['Unreadable', 'TooLarge'])

export type BackgroundImageFailure = typeof BackgroundImageFailure.Type

class BackgroundImageError extends Data.TaggedError('BackgroundImageError')<{
  readonly reason: BackgroundImageFailure
}> {}

const imageKey = 'harness/background-image'

const longestEdge = 2560

const quality = 0.85

const dataUrlPattern = /^data:(image\/[a-z+.-]+);base64,([A-Za-z0-9+/=]+)$/u

const imageBlob = (dataUrl: string) => {
  const match = dataUrlPattern.exec(dataUrl)

  if (match === null) {
    return null
  }

  const [, type = 'image/jpeg', encoded = ''] = match
  const binary = atob(encoded)

  return new Blob([Uint8Array.from(binary, (character) => character.charCodeAt(0))], { type })
}

export const loadBackgroundImage = Effect.gen(function* () {
  const store = yield* KeyValueStore.KeyValueStore
  const dataUrl = yield* store.get(imageKey)
  const blob = dataUrl === undefined ? null : imageBlob(dataUrl)

  return blob === null ? null : URL.createObjectURL(blob)
}).pipe(Effect.orElseSucceed(() => null))

const scaledImage = (file: File) =>
  Effect.tryPromise({
    try: async () => {
      const bitmap = await createImageBitmap(file)

      const scale = Math.min(1, longestEdge / Math.max(bitmap.width, bitmap.height))

      const canvas = new OffscreenCanvas(
        Math.max(1, Math.round(bitmap.width * scale)),
        Math.max(1, Math.round(bitmap.height * scale)),
      )

      canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height)

      bitmap.close()

      return canvas.convertToBlob({ type: 'image/jpeg', quality })
    },
    catch: () => new BackgroundImageError({ reason: 'Unreadable' }),
  })

const storedImage = (file: File) =>
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore
    const blob = yield* scaledImage(file)

    const dataUrl = yield* HtmlFiles.readAsDataUrl(blob).pipe(
      Effect.mapError(() => new BackgroundImageError({ reason: 'Unreadable' })),
    )

    yield* store
      .set(imageKey, dataUrl)
      .pipe(Effect.mapError(() => new BackgroundImageError({ reason: 'TooLarge' })))

    return URL.createObjectURL(blob)
  })

export class SaveBackgroundImage extends Command.Service<SaveBackgroundImage>()(
  'settings/SaveBackgroundImage',
  {
    args: { file: Schema.instanceOf(File) },
    success: Schema.String,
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
  {},
) {
  static readonly layer = this.toLayer(
    Effect.map(
      KeyValueStore.KeyValueStore,
      (store) => () => store.remove(imageKey).pipe(Effect.ignore),
    ),
  )
}
