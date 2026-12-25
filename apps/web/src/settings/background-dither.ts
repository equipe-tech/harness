import { Schema } from 'effect'

export const DitherSettings = Schema.Struct({
  size: Schema.Number,
  strength: Schema.Number,
  contrast: Schema.Number,
})

export const DitherRequest = Schema.Struct({
  image: Schema.instanceOf(Blob),
  settings: DitherSettings,
})
