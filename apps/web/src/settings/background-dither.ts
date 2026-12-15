import { Schema } from 'effect'

import { ditherPixels } from './dither-pixels.ts'

export { ditherPixels }

export const DitherSettings = Schema.Struct({
  size: Schema.Number,
  strength: Schema.Number,
  contrast: Schema.Number,
})

export const DitherRequest = Schema.Struct({
  image: Schema.instanceOf(Blob),
  settings: DitherSettings,
})
