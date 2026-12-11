import { Cache, Data, Effect, Option, Schema } from 'effect'

import type { DitherRequest, DitherSettings } from './background-dither.ts'

const workerPath = '/dither-worker.js'

const renderLimit = '10 seconds'

let worker: Worker | null | undefined

const ditherWorker = () => {
  if (worker === undefined) {
    try {
      worker = new Worker(workerPath, { type: 'module' })
    } catch {
      worker = null
    }
  }

  return worker
}

class DitherUnavailable extends Data.TaggedError('DitherUnavailable') {}

const decodeBlob = Schema.decodeUnknownOption(Schema.instanceOf(Blob))

const renderedInWorker = (request: typeof DitherRequest.Type) =>
  Effect.callback<Blob, DitherUnavailable>((resume) => {
    const target = ditherWorker()

    if (target === null) {
      resume(Effect.fail(new DitherUnavailable()))

      return
    }

    const channel = new MessageChannel()

    channel.port1.addEventListener('message', ({ data }: MessageEvent<unknown>) =>
      resume(
        Option.match(decodeBlob(data), {
          onNone: () => Effect.fail(new DitherUnavailable()),
          onSome: Effect.succeed,
        }),
      ),
    )

    channel.port1.start()

    target.postMessage(request, [channel.port2])

    return Effect.sync(() => channel.port1.close())
  }).pipe(Effect.timeout(renderLimit))

const ditheredImages = Effect.runSync(Cache.make({ capacity: 4, lookup: renderedInWorker }))

export const ditheredImage = (image: Blob, settings: typeof DitherSettings.Type) =>
  Cache.get(ditheredImages, { image, settings }).pipe(Effect.orElseSucceed(() => image))
