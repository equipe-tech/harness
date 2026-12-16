import type { ThreadId } from '@harness/contracts/ids'
import type { CellWorkerShutdown } from '@harness/contracts/thread-event'
import { Context, Deferred, Effect, Option, Queue, Schema } from 'effect'

import type { CellOutput } from './cell-output.ts'
import { HostMessage, workerFlag, WorkerMessage } from './cell-protocol.ts'
import { ToolFailure } from './tool-registry.ts'

declare const HARNESS_BUNDLED: boolean

const runtime =
  typeof HARNESS_BUNDLED === 'boolean' && HARNESS_BUNDLED
    ? { worker: './cell-worker.js', wasm: './quickjs.wasm' }
    : { worker: './cell-worker.ts', wasm: 'quickjs-wasi/quickjs.wasm' }

const decodeWorker = Schema.decodeUnknownOption(WorkerMessage)
const workerUrl = new URL(runtime.worker, import.meta.url)
const interruptGrace = '250 millis'
const closeGrace = '250 millis'

export const CellWorkerFactory = Context.Reference<(url: URL) => Worker>(
  '@harness/agent-loop/CellWorkerFactory',
  { defaultValue: () => (url) => new Worker(url, { smol: true }) },
)

type CellMessage = Exclude<WorkerMessage, { readonly _tag: 'Stopped' | 'Output' }>

const workerError = (message: string): CellMessage => ({ _tag: 'Error', message })

export const compileCellRuntime = Effect.tryPromise({
  try: async () =>
    WebAssembly.compile(await Bun.file(new URL(import.meta.resolve(runtime.wasm))).arrayBuffer()),
  catch: () => new ToolFailure({ message: 'Could not load the JavaScript runtime.' }),
})

export const openCellWorker = (
  start: Omit<Extract<HostMessage, { _tag: 'Start' }>, '_tag' | 'interrupt'>,
  workers: Map<ThreadId, Set<Worker>>,
  threadId: ThreadId,
  output: Pick<CellOutput, 'append'>,
  recordShutdown?: (outcome: CellWorkerShutdown) => void,
) =>
  Effect.gen(function* () {
    const createWorker = yield* CellWorkerFactory
    const inbox = yield* Queue.unbounded<CellMessage>()
    const stopped = yield* Deferred.make<void>()
    const closed = yield* Deferred.make<void>()
    const listeners = new AbortController()
    const interrupt = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
    const flag = new Int32Array(interrupt)
    let flushed = false

    const worker = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const capacity = workers.get(threadId) ?? new Set<Worker>()

        if (capacity.size >= 8) {
          return yield* new ToolFailure({ message: 'No JavaScript cell workers available.' })
        }

        const instance = yield* Effect.try({
          try: () => createWorker(workerUrl),
          catch: () => new ToolFailure({ message: 'Could not start a JavaScript cell worker.' }),
        })

        capacity.add(instance)

        workers.set(threadId, capacity)

        instance.addEventListener(
          'close',
          () => {
            Queue.offerUnsafe(inbox, workerError('The JavaScript cell worker stopped.'))

            Deferred.doneUnsafe(closed, Effect.void)

            Deferred.doneUnsafe(stopped, Effect.void)
          },
          { once: true, signal: listeners.signal },
        )

        instance.addEventListener(
          'error',
          (event) => {
            event.preventDefault()

            Queue.offerUnsafe(inbox, workerError('The JavaScript cell worker failed.'))
          },
          { signal: listeners.signal },
        )

        instance.addEventListener(
          'message',
          (event: MessageEvent<unknown>) => {
            const message = Option.getOrElse(decodeWorker(event.data), () =>
              workerError('Invalid cell worker message.'),
            )

            if (message._tag === 'Output') {
              output.append(message)

              const previous = Atomics.compareExchange(
                flag,
                0,
                workerFlag.outputPending,
                workerFlag.ready,
              )

              if (previous === workerFlag.flushRequested) {
                Atomics.store(flag, 0, workerFlag.ready)

                instance.postMessage(HostMessage.make({ _tag: 'Flush' }))
              }
            } else if (message._tag === 'Stopped') {
              flushed = true

              Deferred.doneUnsafe(stopped, Effect.void)
            } else {
              Queue.offerUnsafe(inbox, message)
            }
          },
          { signal: listeners.signal },
        )

        return instance
      }),
      (instance) =>
        Effect.gen(function* () {
          if (!Deferred.isDoneUnsafe(stopped)) {
            Atomics.store(flag, 0, workerFlag.interrupted)

            instance.postMessage(HostMessage.make({ _tag: 'Cancel' }))

            yield* Deferred.await(stopped).pipe(Effect.timeoutOption(interruptGrace))
          }

          if (!Deferred.isDoneUnsafe(closed)) {
            instance.terminate()

            const close = yield* Deferred.await(closed).pipe(Effect.timeoutOption(closeGrace))

            if (Option.isNone(close)) {
              instance.unref()

              recordShutdown?.('Abandoned')

              return
            }
          }

          recordShutdown?.('Closed')
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              listeners.abort()

              if (!flushed) {
                output.append({
                  text: '[Cell output incomplete: worker did not flush.]',
                  truncated: true,
                })
              }

              const capacity = workers.get(threadId)

              if (capacity?.delete(instance) && capacity.size === 0) {
                workers.delete(threadId)
              }
            }).pipe(Effect.andThen(Queue.shutdown(inbox))),
          ),
        ),
    )

    const send = (message: HostMessage) => Effect.sync(() => worker.postMessage(message))

    yield* send({ _tag: 'Start', interrupt, ...start })

    return { receive: Queue.take(inbox), send }
  })
