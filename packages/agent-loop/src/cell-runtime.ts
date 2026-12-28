import type { ThreadId } from '@harness/contracts/ids'
import type { AttachmentUpload } from '@harness/contracts/input-attachment'
import type { CellDelivery, CellWorkerShutdown } from '@harness/contracts/thread-event'
import {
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
import { observerSlot, workerFlag, WorkerMessage } from './cell-protocol.ts'
import type { CellTool, HostMessage } from './cell-protocol.ts'
import { checkoutCellWorker } from './cell-worker-pool.ts'
import { ToolFailure } from './tool-registry.ts'

export { CellWorkerFactory } from './cell-worker-pool.ts'

const decodeWorker = Schema.decodeUnknownOption(WorkerMessage)
const interruptGrace = '250 millis'

type CellMessage = Exclude<
  WorkerMessage,
  { readonly _tag: 'Stopped' | 'Output' | 'Yield' | 'Image' }
>

const workerError = (message: string): CellMessage => ({ _tag: 'Error', message })

export const compileCellRuntime = Effect.tryPromise({
  try: async () => {
    const bytes = await Bun.file(
      new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm')),
    ).arrayBuffer()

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
  private readonly unread = Latch.makeUnsafe()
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

  readonly awaitUnread: Effect.Effect<void> = this.unread.await

  append(batch: RetainedText): void {
    this.pending.append(batch)

    if (this.pending.hasContent) {
      this.unread.openUnsafe()
    }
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

    this.unread.openUnsafe()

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

    if (!this.pending.hasContent && this.images.length === 0) {
      this.unread.closeUnsafe()
    }
  }
}

let nextCatalog = 0

const shareTools = Fn.memoize((tools: ReadonlyArray<CellTool>) => ({
  id: ++nextCatalog,
  tools: tools.map(({ name, help }) => {
    const bytes = new SharedArrayBuffer(Buffer.byteLength(help))

    Buffer.from(bytes).write(help)

    return { name, help: bytes }
  }),
}))

type WorkerStart = Omit<
  Extract<HostMessage, { _tag: 'Start' }>,
  '_tag' | 'session' | 'catalog' | 'interrupt' | 'wasm' | 'tools'
> & {
  readonly wasm: WebAssembly.Module
  readonly tools: ReadonlyArray<CellTool>
}

type Lease = Effect.Success<ReturnType<typeof checkoutCellWorker>>

const connect = (lease: Lease, output: CellStream, inbox: Queue.Queue<CellMessage>) => {
  const { worker, pooled } = lease
  const session = pooled ? lease.nextSession() : undefined
  const { flag } = output
  const controller = new AbortController()
  const { signal } = controller
  const stopped = Deferred.makeUnsafe<void>()
  let flushed = false
  let reusable = false
  let accepted = false
  let failed = false

  const post = (message: HostMessage) =>
    worker.postMessage(
      session === undefined || message._tag === 'Configure' ? message : { ...message, session },
    )

  const fail = (message: string) => {
    failed = true

    Queue.offerUnsafe(inbox, workerError(message))
  }

  const append = (message: Extract<WorkerMessage, { _tag: 'Output' }>) => {
    output.append(message)

    const previous = Atomics.compareExchange(flag, 0, workerFlag.outputPending, workerFlag.ready)

    if (previous === workerFlag.flushRequested) {
      Atomics.store(flag, 0, workerFlag.ready)

      post({ _tag: 'Flush' })
    }
  }

  const receive = (message: WorkerMessage) => {
    if (message.session !== session) {
      return
    }

    switch (message._tag) {
      case 'Output':
        append(message)

        break
      case 'Yield':
        output.publish(message)

        break
      case 'Image':
        if (!output.appendImage(message)) {
          fail('Cell image output limit exceeded.')
        }

        break
      case 'Stopped':
        flushed = true

        reusable = message.reusable === true

        Deferred.doneUnsafe(stopped, Effect.void)

        break
      default: {
        const { session: _session, ...payload } = message

        Queue.offerUnsafe(inbox, payload)
      }
    }
  }

  const onMessage = (event: { readonly data: unknown }) =>
    Option.match(decodeWorker(event.data), {
      onSome: receive,
      onNone: () => fail('Invalid cell worker message.'),
    })

  worker.addEventListener(
    'close',
    () => {
      fail('The JavaScript cell worker stopped.')

      Deferred.doneUnsafe(stopped, Effect.void)
    },
    { once: true, signal },
  )

  worker.addEventListener('error', () => fail('The JavaScript cell worker failed.'), { signal })

  worker.addEventListener('message', onMessage, { signal })

  const begin = ({ wasm, tools, ...rest }: WorkerStart) => {
    const shared = shareTools(tools)
    const update = session === undefined ? undefined : lease.configure(wasm, shared.id)

    if (update !== undefined) {
      post({ _tag: 'Configure', wasm: update, catalog: shared.id, tools: shared.tools })
    }

    post({
      _tag: 'Start',
      interrupt: flag.buffer,
      ...(session === undefined ? { wasm, tools: shared.tools } : { catalog: shared.id }),
      ...rest,
    })
  }

  const accept = (message: CellMessage) => {
    accepted = message._tag === 'Done'

    return message
  }

  const release = Effect.fnUntraced(function* (
    success: boolean,
    recordShutdown?: (outcome: CellWorkerShutdown) => void,
  ) {
    const completed = pooled && success && accepted

    if (!Deferred.isDoneUnsafe(stopped)) {
      if (!completed) {
        Atomics.store(flag, 0, workerFlag.interrupted)

        post({ _tag: 'Cancel' })
      }

      yield* Deferred.await(stopped).pipe(Effect.timeoutOption(interruptGrace))
    }

    if (!completed || !reusable || failed || !lease.healthy()) {
      const outcome = yield* lease.close

      recordShutdown?.(outcome)
    }
  })

  const detach = () => {
    controller.abort()

    if (!flushed) {
      output.append({
        text: '[Cell output incomplete: worker did not flush.]',
        truncated: true,
      })
    }
  }

  return { begin, post, accept, release, detach }
}

export const openCellWorker = (
  start: WorkerStart,
  workers: Map<ThreadId, number>,
  threadId: ThreadId,
  output: CellStream,
  recordShutdown?: (outcome: CellWorkerShutdown) => void,
) =>
  Effect.gen(function* () {
    const inbox = yield* Queue.unbounded<CellMessage>()

    const releaseSlot = Effect.sync(() => {
      const remaining = (workers.get(threadId) ?? 0) - 1

      if (remaining > 0) {
        workers.set(threadId, remaining)
      } else {
        workers.delete(threadId)
      }
    })

    const port = yield* Effect.uninterruptibleMask((restore) => {
      const active = workers.get(threadId) ?? 0

      if (active >= 8) {
        return new ToolFailure({ message: 'No JavaScript cell workers available.' })
      }

      workers.set(threadId, active + 1)

      const open = restore(checkoutCellWorker(!start.durability && !start.historical)).pipe(
        Effect.map((lease) => connect(lease, output, inbox)),
        Effect.onError(() => releaseSlot),
      )

      return Effect.acquireRelease(open, (connection, exit) =>
        connection
          .release(Exit.isSuccess(exit), recordShutdown)
          .pipe(
            Effect.ensuring(
              Effect.sync(connection.detach).pipe(
                Effect.andThen(releaseSlot),
                Effect.andThen(Queue.shutdown(inbox)),
              ),
            ),
          ),
      )
    })

    port.begin(start)

    return {
      receive: Queue.take(inbox),
      accept: port.accept,
      send: (message: HostMessage) => Effect.sync(() => port.post(message)),
    }
  })
