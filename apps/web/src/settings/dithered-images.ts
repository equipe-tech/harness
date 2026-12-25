import { Cache, Duration, Effect, Exit, Option, Schema } from 'effect'

import { makeWorkerConnection } from '../worker-connection.ts'
import type { RequestWorker } from '../worker-connection.ts'
import type { DitherRequest, DitherSettings } from './background-dither.ts'

const workerPath = '/dither-worker.js'

const isBlob = Schema.is(Schema.instanceOf(Blob))

const isPng = (data: unknown): data is Blob => isBlob(data) && data.type === 'image/png'

export const makeDitheredImage = (start: () => RequestWorker<typeof DitherRequest.Type>) => {
  const lookup = makeWorkerConnection(start, isPng)

  const images = Effect.runSync(
    Cache.makeWith(lookup, {
      capacity: 4,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    }),
  )

  return (image: Blob, settings: typeof DitherSettings.Type, adjusting = false) =>
    Effect.gen(function* () {
      const request = { image, settings }

      if (adjusting) {
        const cached = yield* Cache.getOption(images, request)

        if (Option.isSome(cached)) {
          return cached.value
        }

        yield* Effect.sleep('80 millis')
      }

      return yield* Cache.get(images, request)
    }).pipe(Effect.orElseSucceed(() => image))
}

export const ditheredImage = makeDitheredImage(() => new Worker(workerPath, { type: 'module' }))
