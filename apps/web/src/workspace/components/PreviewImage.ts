import { Effect, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'

const showFile = (element: HTMLImageElement | HTMLMediaElement, file: Blob) =>
  Effect.callback<never>(() => {
    const url = URL.createObjectURL(file)

    element.src = url

    return Effect.sync(() => URL.revokeObjectURL(url))
  })

export const PreviewImage = Mount.make(
  'PreviewImage',
  { args: { file: Schema.instanceOf(Blob) } },
  (image: HTMLImageElement, _initial, changes) =>
    changes.pipe(
      Stream.switchMap(({ file }) => Stream.fromEffect(showFile(image, file))),
      Stream.runDrain,
      Effect.as(Component.noop),
    ),
)

export const PreviewMedia = Mount.make(
  'PreviewMedia',
  { args: { file: Schema.instanceOf(Blob) } },
  (media: HTMLMediaElement, { file }) => showFile(media, file),
)
