import { Effect, Equal, Option, Stream } from 'effect'

import type { DitherSettings } from './background-dither.ts'

type Source = { readonly image: Blob; readonly dither: typeof DitherSettings.Type | null }

type Draw = (image: Blob, settings: typeof DitherSettings.Type) => Effect.Effect<Blob>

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

      const changedLevel = Option.isSome(previous) && previous.value.image === image

      const rendered = Stream.fromEffect(
        Effect.gen(function* () {
          if (changedLevel) {
            yield* Effect.sleep('80 millis')
          }

          const result = yield* draw(image, dither)

          return { image: result, pixelated: result !== image }
        }),
      )

      return changedLevel ? rendered : Stream.concat(original, rendered)
    }),
    Stream.changesWith(
      (left, right) => left.image === right.image && left.pixelated === right.pixelated,
    ),
  )
