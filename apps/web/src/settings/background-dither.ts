import { Schema } from 'effect'

export const DitherSettings = Schema.Struct({
  size: Schema.Number,
  strength: Schema.Number,
  contrast: Schema.Number,
})

export type DitherRequest = {
  readonly image: Blob
  readonly settings: typeof DitherSettings.Type
}
