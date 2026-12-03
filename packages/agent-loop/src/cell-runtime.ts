import type { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Option, Queue, Schema } from 'effect'

import { HostMessage, WorkerMessage } from './cell-protocol.ts'
import { ToolFailure } from './tool-registry.ts'

const decodeWorker = Schema.decodeUnknownOption(WorkerMessage)
const workerUrl = new URL('./cell-worker.ts', import.meta.url)

type CellMessage = Exclude<WorkerMessage, { readonly _tag: 'Stopped' }>

const workerError = (message: string): CellMessage => ({ _tag: 'Error', message })

export const compileCellRuntime = Effect.tryPromise({
  try: async () =>
    WebAssembly.compile(
      await Bun.file(new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm'))).arrayBuffer(),
    ),
  catch: () => new ToolFailure({ message: 'Could not load the JavaScript runtime.' }),
})

export const openCellWorker = (
  start: Omit<Extract<HostMessage, { _tag: 'Start' }>, '_tag' | 'interrupt'>,
  workers: Map<ThreadId, Set<Worker>>,
  threadId: ThreadId,
) =>
  Effect.gen(function* () {
    const inbox = yield* Queue.unbounded<CellMessage>()
    const closed = yield* Deferred.make<void>()
    const interrupt = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
    const flag = new Int32Array(interrupt)

    const worker = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const capacity = workers.get(threadId) ?? new Set<Worker>()

        if (capacity.size >= 8) {
          return yield* new ToolFailure({ message: 'No JavaScript cell workers available.' })
        }

        const instance = yield* Effect.try({
          try: () => new Worker(workerUrl, { smol: true }),
          catch: () => new ToolFailure({ message: 'Could not start a JavaScript cell worker.' }),
        })

        capacity.add(instance)

        workers.set(threadId, capacity)

        instance.addEventListener(
          'close',
          () => {
            capacity.delete(instance)

            if (capacity.size === 0) {
              workers.delete(threadId)
            }

            Queue.offerUnsafe(inbox, workerError('The JavaScript cell worker stopped.'))

            Deferred.doneUnsafe(closed, Effect.void)
          },
          { once: true },
        )

        instance.addEventListener('error', (event) => {
          event.preventDefault()

          Queue.offerUnsafe(inbox, workerError('The JavaScript cell worker failed.'))
        })

        instance.addEventListener('message', (event: MessageEvent<unknown>) => {
          const message = Option.getOrElse(decodeWorker(event.data), () =>
            workerError('Invalid cell worker message.'),
          )

          if (message._tag === 'Stopped') {
            instance.terminate()
          } else {
            Queue.offerUnsafe(inbox, message)
          }
        })

        return instance
      }),
      (instance) =>
        Effect.sync(() => {
          if (!workers.get(threadId)?.has(instance)) {
            return
          }

          Atomics.store(flag, 0, 1)

          instance.postMessage(HostMessage.make({ _tag: 'Cancel' }))

          const fallback = setTimeout(() => instance.terminate(), 5000).unref()

          instance.addEventListener('close', () => clearTimeout(fallback), { once: true })

          instance.unref()
        }).pipe(Effect.ensuring(Queue.shutdown(inbox))),
    )

    const send = (message: HostMessage) => Effect.sync(() => worker.postMessage(message))

    yield* send({ _tag: 'Start', interrupt, ...start })

    return { receive: Queue.take(inbox), send, closed: Deferred.await(closed) }
  })
