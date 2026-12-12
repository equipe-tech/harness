import { Cache, Data, Deferred, Duration, Effect, Exit, Option, Schema } from 'effect'

import type { DitherRequest, DitherSettings } from './background-dither.ts'

const workerPath = '/dither-worker.js'

const renderLimit = '10 seconds'

class DitherUnavailable extends Data.TaggedError('DitherUnavailable') {}

type RenderWorker = EventTarget & {
  readonly postMessage: (request: typeof DitherRequest.Type, transfer: [MessagePort]) => void
  readonly terminate: () => void
}

const isBlob = Schema.is(Schema.instanceOf(Blob))

const render = (worker: RenderWorker, request: typeof DitherRequest.Type) =>
  Effect.acquireUseRelease(
    Effect.sync(() => new MessageChannel()),
    ({ port1, port2 }) =>
      Effect.callback<Blob, DitherUnavailable>((resume) => {
        const failed = () => resume(Effect.fail(new DitherUnavailable()))

        port1.onmessage = ({ data }: MessageEvent<unknown>) =>
          isBlob(data) && data.type === 'image/png' ? resume(Effect.succeed(data)) : failed()

        port1.onmessageerror = failed

        try {
          worker.postMessage(request, [port2])
        } catch {
          failed()
        }
      }),
    ({ port1, port2 }) =>
      Effect.sync(() => {
        port1.close()

        port2.close()
      }),
  )

export const makeDitheredImage = (start: () => RenderWorker) => {
  const connect = () => {
    const worker = start()
    const failed = Deferred.makeUnsafe<never, DitherUnavailable>()

    const discard = () => {
      if (current?.worker !== worker) {
        return
      }

      current = undefined

      worker.terminate()

      Deferred.doneUnsafe(failed, Effect.fail(new DitherUnavailable()))
    }

    worker.addEventListener('error', discard, { once: true })

    return { worker, failed, discard }
  }

  let current: ReturnType<typeof connect> | undefined

  const lookup = (request: typeof DitherRequest.Type) =>
    Effect.gen(function* () {
      const target = yield* Effect.try({
        try: () => (current ??= connect()),
        catch: () => new DitherUnavailable(),
      })

      return yield* render(target.worker, request).pipe(
        Effect.raceFirst(Deferred.await(target.failed)),
        Effect.timeout(renderLimit),
        Effect.tapErrorTag('TimeoutError', () => Effect.sync(target.discard)),
      )
    })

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
