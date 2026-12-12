import { Effect, Equal, Option, Stream } from 'effect'

import type { DitherSettings } from './background-dither.ts'

type Source = { readonly image: Blob; readonly dither: typeof DitherSettings.Type | null }

type Draw = (
  image: Blob,
  settings: typeof DitherSettings.Type,
  adjusting: boolean,
) => Effect.Effect<Blob>

const sameSource = (left: Source, right: Source) =>
  left.image === right.image && Equal.equals(left.dither, right.dither)

export const backdropFrames = (sources: Stream.Stream<Source>, draw: Draw) =>
  sources.pipe(
    Stream.changesWith(sameSource),
    Stream.zipWithPrevious,
    Stream.switchMap(([previous, { image, dither }]) => {
      const original = Stream.make({ image, pixelated: false })

      if (dither === null || dither.strength === 0) {
        return original
      }

      const sameImage = Option.isSome(previous) && previous.value.image === image
      const adjusting = sameImage && previous.value.dither !== null

      const rendered = Stream.fromEffect(
        Effect.map(draw(image, dither, adjusting), (result) => ({
          image: result,
          pixelated: result !== image,
        })),
      )

      return sameImage ? rendered : Stream.concat(original, rendered)
    }),
    Stream.changesWith(
      (left, right) => left.image === right.image && left.pixelated === right.pixelated,
    ),
  )
