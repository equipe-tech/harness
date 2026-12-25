import { Data, Deferred, Effect } from 'effect'

const replyLimit = '10 seconds'

class WorkerUnavailable extends Data.TaggedError('WorkerUnavailable') {}

class WorkerRequestFailed extends Data.TaggedError('WorkerRequestFailed') {}

export type RequestWorker<Request> = EventTarget & {
  readonly postMessage: (request: Request, transfer: [MessagePort]) => void
  readonly terminate: () => void
}

const exchange = <Request, Reply>(
  worker: RequestWorker<Request>,
  request: Request,
  isReply: (data: unknown) => data is Reply,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => new MessageChannel()),
    ({ port1, port2 }) =>
      Effect.callback<Reply, WorkerRequestFailed>((resume) => {
        const failed = () => resume(Effect.fail(new WorkerRequestFailed()))

        port1.onmessage = ({ data }: MessageEvent<unknown>) =>
          isReply(data) ? resume(Effect.succeed(data)) : failed()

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

export const makeWorkerConnection = <Request, Reply>(
  start: () => RequestWorker<Request>,
  isReply: (data: unknown) => data is Reply,
) => {
  const connect = () => {
    const worker = start()
    const failed = Deferred.makeUnsafe<never, WorkerUnavailable | WorkerRequestFailed>()
    let loaded = false

    const discard = () => {
      if (current?.worker !== worker) {
        return
      }

      current = undefined

      worker.terminate()

      Deferred.doneUnsafe(
        failed,
        Effect.fail(loaded ? new WorkerRequestFailed() : new WorkerUnavailable()),
      )
    }

    worker.addEventListener('error', discard, { once: true })

    worker.addEventListener('message', () => {
      loaded = true
    })

    return { worker, failed, discard }
  }

  let current: ReturnType<typeof connect> | undefined

  return (request: Request) =>
    Effect.gen(function* () {
      const target = yield* Effect.try({
        try: () => (current ??= connect()),
        catch: () => new WorkerUnavailable(),
      })

      return yield* exchange(target.worker, request, isReply).pipe(
        Effect.raceFirst(Deferred.await(target.failed)),
        Effect.timeout(replyLimit),
        Effect.tapErrorTag('TimeoutError', () => Effect.sync(target.discard)),
        Effect.catchTag('TimeoutError', () => Deferred.await(target.failed)),
      )
    })
}
