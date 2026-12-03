import { Effect, Option, Queue, Schema } from 'effect'

import { HostMessage, WorkerMessage } from './cell-protocol.ts'
import { ToolFailure } from './tool-registry.ts'

const decodeWorker = Schema.decodeUnknownOption(WorkerMessage)
const workerUrl = new URL('./cell-worker.ts', import.meta.url)

const workerError = (message: string): WorkerMessage => ({ _tag: 'Error', message })

export const compileCellRuntime = Effect.tryPromise({
  try: async () =>
    WebAssembly.compile(
      await Bun.file(new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm'))).arrayBuffer(),
    ),
  catch: () => new ToolFailure({ message: 'Could not load the JavaScript runtime.' }),
})

export const openCellWorker = (
  start: Omit<Extract<HostMessage, { _tag: 'Start' }>, '_tag' | 'interrupt'>,
  capacity: Set<Worker>,
) =>
  Effect.gen(function* () {
    const inbox = yield* Queue.unbounded<WorkerMessage>()
    const interrupt = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
    const flag = new Int32Array(interrupt)

    const worker = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          if (capacity.size >= 8) {
            throw new Error('No JavaScript cell workers available.')
          }

          const instance = new Worker(workerUrl, { smol: true })

          capacity.add(instance)

          instance.addEventListener(
            'close',
            () => {
              capacity.delete(instance)

              Queue.offerUnsafe(inbox, workerError('The JavaScript cell worker stopped.'))
            },
            { once: true },
          )

          instance.addEventListener('error', (event) => {
            event.preventDefault()

            Queue.offerUnsafe(inbox, workerError('The JavaScript cell worker failed.'))
          })

          instance.addEventListener('message', (event: MessageEvent<unknown>) => {
            Queue.offerUnsafe(
              inbox,
              Option.getOrElse(decodeWorker(event.data), () =>
                workerError('Invalid cell worker message.'),
              ),
            )
          })

          return instance
        },
        catch: () => new ToolFailure({ message: 'Could not start a JavaScript cell worker.' }),
      }),
      (instance) =>
        Effect.sync(() => {
          Atomics.store(flag, 0, 1)

          instance.postMessage(HostMessage.make({ _tag: 'Cancel' }))

          instance.terminate()

          instance.unref()
        }).pipe(Effect.ensuring(Queue.shutdown(inbox))),
    )

    const send = (message: HostMessage) => Effect.sync(() => worker.postMessage(message))

    yield* send({ _tag: 'Start', interrupt, ...start })

    return { receive: Queue.take(inbox), send }
  })
