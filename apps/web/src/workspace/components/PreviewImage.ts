import { Effect, Schema } from 'effect'
import { Mount } from 'effect/ui'

export const PreviewImage = Mount.make(
  'PreviewImage',
  { args: { file: Schema.instanceOf(Blob) } },
  (image: HTMLImageElement, { file }) =>
    Effect.callback<never>(() => {
      const url = URL.createObjectURL(file)

      image.src = url

      return Effect.sync(() => URL.revokeObjectURL(url))
    }),
)
