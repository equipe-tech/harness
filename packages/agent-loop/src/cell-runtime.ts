import type { ThreadId } from '@harness/contracts/ids'
import type { AttachmentUpload } from '@harness/contracts/input-attachment'
import type { CellDelivery, CellWorkerShutdown } from '@harness/contracts/thread-event'
import {
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Function as Fn,
  Latch,
  Option,
  Queue,
  Schema,
} from 'effect'

import { cellImageBudget } from './cell-image.ts'
import { CellOutput } from './cell-output.ts'
import type { RetainedText } from './cell-output.ts'
import { HostMessage, observerSlot, workerFlag, WorkerMessage } from './cell-protocol.ts'
import type { CellTool } from './cell-protocol.ts'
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

type CellMessage = Exclude<
  WorkerMessage,
  { readonly _tag: 'Stopped' | 'Output' | 'Yield' | 'Image' }
>

const workerError = (message: string): CellMessage => ({ _tag: 'Error', message })

export const compileCellRuntime = Effect.tryPromise({
  try: async () => {
    const bytes = await Bun.file(new URL(import.meta.resolve(runtime.wasm))).arrayBuffer()

    return {
      wasm: await WebAssembly.compile(bytes),
      fingerprint: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
    }
  },
  catch: () => new ToolFailure({ message: 'Could not load the JavaScript runtime.' }),
}).pipe(
  Effect.cachedWithTTL((exit) => (Exit.isSuccess(exit) ? Duration.infinity : 0)),
  Effect.runSync,
)

export class CellStream {
  readonly flag = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT))
  private readonly yielded = Latch.makeUnsafe()
  private pending = new CellOutput()
  private checkpoint: CellOutput | undefined
  private generation = 0
  private readonly images: Array<AttachmentUpload> = []
  private readonly reserve = cellImageBudget()
  private imageCut = 0
  private observer: number | undefined = this.arm()

  private arm() {
    const id = ++this.generation

    Atomics.store(this.flag, observerSlot, id)

    return id
  }

  awaitYield(): Effect.Effect<void> {
    this.observer ??= this.arm()

    return this.yielded.await
  }

  append(batch: RetainedText): void {
    this.pending.append(batch)
  }

  publish({ observer, output }: Extract<WorkerMessage, { _tag: 'Yield' }>): void {
    if (output) {
      this.append(output)
    }

    if (observer === this.observer) {
      this.imageCut = this.images.length
      this.checkpoint = this.pending
      this.pending = new CellOutput()

      this.yielded.openUnsafe()
    }
  }

  appendImage({ mediaType, bytes }: Extract<WorkerMessage, { _tag: 'Image' }>): boolean {
    const index = this.reserve(bytes.length)

    if (!index) {
      return false
    }

    const name = `cell-image-${index}.${mediaType.slice('image/'.length)}`

    this.images.push({ name, mediaType, bytes })

    return true
  }

  drainImages(status: CellDelivery['status']): ReadonlyArray<AttachmentUpload> {
    const count = status === 'Yielded' && this.checkpoint ? this.imageCut : this.images.length

    return this.images.splice(0, count)
  }

  get hasCheckpoint(): boolean {
    return this.checkpoint !== undefined
  }

  private merge() {
    if (this.checkpoint) {
      const rest = this.pending.drain('')

      if (rest) {
        this.checkpoint.append(rest)
      }

      this.pending = this.checkpoint
      this.checkpoint = undefined
    }
  }

  drain(status: CellDelivery['status']): RetainedText | undefined {
    if (status === 'Yielded' && this.checkpoint) {
      const first = this.checkpoint

      this.checkpoint = undefined

      return first.drain()
    }

    this.merge()

    return this.pending.drain()
  }

  endObservation(): void {
    Atomics.store(this.flag, observerSlot, 0)

    this.observer = undefined

    this.yielded.closeUnsafe()

    this.merge()
  }
}

const shareTools = Fn.memoize((tools: ReadonlyArray<CellTool>) =>
  tools.map(({ name, help }) => {
    const bytes = new SharedArrayBuffer(Buffer.byteLength(help))

    Buffer.from(bytes).write(help)

    return { name, help: bytes }
  }),
)

export const openCellWorker = (
  start: Omit<Extract<HostMessage, { _tag: 'Start' }>, '_tag' | 'interrupt' | 'tools'> & {
    readonly tools: ReadonlyArray<CellTool>
  },
  workers: Map<ThreadId, Set<Worker>>,
  threadId: ThreadId,
  output: CellStream,
  recordShutdown?: (outcome: CellWorkerShutdown) => void,
) =>
  Effect.gen(function* () {
    const createWorker = yield* CellWorkerFactory
    const inbox = yield* Queue.unbounded<CellMessage>()
    const stopped = yield* Deferred.make<void>()
    const closed = yield* Deferred.make<void>()
    const signal = yield* Effect.abortSignal
    const { flag } = output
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
          { once: true, signal },
        )

        instance.addEventListener(
          'error',
          (event) => {
            event.preventDefault()

            Queue.offerUnsafe(inbox, workerError('The JavaScript cell worker failed.'))
          },
          { signal },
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
            } else if (message._tag === 'Yield') {
              output.publish(message)
            } else if (message._tag === 'Image') {
              if (!output.appendImage(message)) {
                Queue.offerUnsafe(inbox, workerError('Cell image output limit exceeded.'))
              }
            } else if (message._tag === 'Stopped') {
              flushed = true

              Deferred.doneUnsafe(stopped, Effect.void)
            } else {
              Queue.offerUnsafe(inbox, message)
            }
          },
          { signal },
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

    yield* send({ _tag: 'Start', interrupt: flag.buffer, ...start, tools: shareTools(start.tools) })

    return { receive: Queue.take(inbox), send }
  })
