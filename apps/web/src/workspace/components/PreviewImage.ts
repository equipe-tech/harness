import { Effect, Schema } from 'effect'
import { Mount } from 'effect/ui'

const showFile = (element: HTMLImageElement | HTMLMediaElement, file: Blob) =>
  Effect.callback<never>(() => {
    const url = URL.createObjectURL(file)

    element.src = url

    return Effect.sync(() => URL.revokeObjectURL(url))
  })

export const PreviewImage = Mount.make(
  'PreviewImage',
  { args: { file: Schema.instanceOf(Blob) } },
  (image: HTMLImageElement, { file }) => showFile(image, file),
)

export const PreviewMedia = Mount.make(
  'PreviewMedia',
  { args: { file: Schema.instanceOf(Blob) } },
  (media: HTMLMediaElement, { file }) => showFile(media, file),
)
