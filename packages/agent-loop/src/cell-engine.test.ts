import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import type { HostMessage, WorkerMessage } from './cell-protocol.ts'
import {
  CellStream,
  CellWorkerFactory,
  compileCellRuntime,
  openCellWorker,
} from './cell-runtime.ts'
import { CellWorkerPool } from './cell-worker-pool.ts'

const thread = ThreadId.make('engine')
const emptyEngine = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))
const refused = { _tag: 'Error', message: 'Invalid cell worker message.' } as const

const recordEngines = () => {
  const engines: Array<WebAssembly.Module | undefined> = []

  class RecordingWorker extends Worker {
    override postMessage(message: HostMessage) {
      if (message._tag !== 'Start' || !message.port) {
        throw new Error('Expected a pooled cell.')
      }

      engines.push(message.wasm)

      super.postMessage(message, [message.port])
    }
  }

  return { engines, create: (url: URL) => new RecordingWorker(url, { smol: true }) }
}

const play = (wasm: WebAssembly.Module, source: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const worker = yield* openCellWorker(
        { wasm, source, tools: [] },
        new Map(),
        thread,
        new CellStream(),
      )

      return worker.accept(yield* worker.receive)
    }),
  )

test('a pooled worker receives its engine once, and again after a change or a replacement', () => {
  const { engines, create } = recordEngines()

  return Effect.gen(function* () {
    const { wasm } = yield* compileCellRuntime

    const first = yield* play(wasm, '1')
    const second = yield* play(wasm, '2')

    yield* play(emptyEngine, '3')

    const changed = yield* play(wasm, '4')
    const failed = yield* play(wasm, 'throw new Error("stop")')
    const replaced = yield* play(wasm, '5')

    expect([first, second, changed, failed, replaced]).toMatchObject([
      { _tag: 'Done', value: '1' },
      { _tag: 'Done', value: '2' },
      { _tag: 'Done', value: '4' },
      { _tag: 'Error', message: 'stop' },
      { _tag: 'Done', value: '5' },
    ])

    expect(engines.map((engine) => engine && (engine === wasm ? 'engine' : 'empty'))).toEqual([
      'engine',
      undefined,
      'empty',
      'engine',
      undefined,
      'engine',
    ])
  }).pipe(
    Effect.provide(CellWorkerPool.layer),
    Effect.provideService(CellWorkerFactory, create),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

const start = (wasm?: WebAssembly.Module) => ({
  _tag: 'Start' as const,
  interrupt: new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT),
  source: '6 * 7',
  tools: [],
  ...(wasm && { wasm }),
})

const collect = () => {
  const messages: Array<WorkerMessage> = []
  const stopped = Promise.withResolvers<Array<WorkerMessage>>()

  const receive = ({ data }: { readonly data: WorkerMessage }) => {
    messages.push(data)

    if (data._tag === 'Stopped') {
      stopped.resolve(messages)
    }
  }

  return { messages, receive, stopped: stopped.promise }
}

test('a worker without an engine refuses a pooled cell and keeps serving later cells', async () => {
  const { wasm } = await Effect.runPromise(compileCellRuntime)

  const worker = new Worker(new URL('./cell-worker.ts', import.meta.url), { smol: true })

  const exchange = (engine?: WebAssembly.Module) => {
    const { port1, port2 } = new MessageChannel()
    const { receive, stopped } = collect()

    port1.onmessage = receive

    worker.postMessage({ ...start(engine), port: port2 }, [port2])

    return stopped.finally(() => port1.close())
  }

  const completed: Array<WorkerMessage> = [
    { _tag: 'Done', value: '42' },
    { _tag: 'Stopped', reusable: true },
  ]

  try {
    expect(await exchange()).toEqual([refused, { _tag: 'Stopped' }])

    expect(await exchange(wasm)).toEqual(completed)

    expect(await exchange()).toEqual(completed)
  } finally {
    worker.terminate()
  }
})

test('a dedicated worker without an engine reports the invalid start and closes', async () => {
  const worker = new Worker(new URL('./cell-worker.ts', import.meta.url), { smol: true })
  const { messages, receive } = collect()
  const closed = Promise.withResolvers<void>()

  worker.onmessage = receive

  worker.addEventListener('close', () => closed.resolve())

  try {
    worker.postMessage(start())

    await closed.promise

    expect(messages).toEqual([refused])
  } finally {
    worker.terminate()
  }
})
