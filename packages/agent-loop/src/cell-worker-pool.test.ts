import { expect, test } from 'bun:test'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import {
  CellStream,
  CellWorkerFactory,
  compileCellRuntime,
  openCellWorker,
} from './cell-runtime.ts'
import { CellWorkerPool, checkoutCellWorker } from './cell-worker-pool.ts'
import { CodeModeCells } from './code-mode-cells.ts'
import { ThreadStore } from './thread-store.ts'

const workerCounts = () => {
  let started = 0
  let closed = 0
  const firstClose = Deferred.makeUnsafe<void>()

  const create = (url: URL) => {
    const worker = new Worker(url, { smol: true })

    started++

    worker.addEventListener('close', () => {
      closed++

      Deferred.doneUnsafe(firstClose, Effect.void)
    })

    return worker
  }

  return {
    create,
    counts: () => ({ started, closed }),
    firstClose: Deferred.await(firstClose),
  }
}

const cellsLayer = CodeModeCells.layer.pipe(
  Layer.provide([ThreadStore.sqlite(':memory:'), CellWorkerPool.layer]),
)

const execute = Effect.fnUntraced(function* (name: string, source: string) {
  const cells = yield* CodeModeCells
  const owner = { threadId: ThreadId.make(name), runId: RunId.make(name) }

  const id = yield* cells.start({
    ...owner,
    source,
    tools: [{ name, help: name }],
    toolCallId: ToolCallId.make(name),
    invoke: (_, call) => Effect.succeed({ _tag: 'Completed', content: call.name }),
  })

  return yield* cells.observe(owner, id, { yieldRequested: Effect.never, yieldTimeMs: Infinity })
})

test('a shared worker starts a fresh guest for each thread and retires after a guest error', async () => {
  const hosts = workerCounts()

  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* execute(
        'alpha',
        'store("key", 1); globalThis.local = 5; text("alpha"); 6',
      )

      const next = yield* execute(
        'beta',
        '[typeof local, typeof load("key"), api(), await tools.beta({})]',
      )

      const reused = hosts.counts()
      const failure = yield* execute('gamma', 'throw new Error("stop")')
      const replacement = yield* execute('delta', '9')

      return { first, next, reused, failure, replacement }
    }).pipe(
      Effect.provide(cellsLayer),
      Effect.provideService(CellWorkerFactory, hosts.create),
      Effect.timeout('30 seconds'),
    ),
  )

  expect(observed).toMatchObject({
    first: { state: { _tag: 'Completed', value: '6' }, output: 'alpha' },
    next: {
      state: { _tag: 'Completed', value: '["undefined","undefined",["beta"],"beta"]' },
      output: '',
    },
    reused: { started: 1, closed: 0 },
    failure: { state: { _tag: 'Failed', message: 'stop' } },
    replacement: { state: { _tag: 'Completed', value: '9' } },
  })

  expect(hosts.counts()).toEqual({ started: 2, closed: 2 })
})

test('an old tool reply cannot satisfy the next cell on the same worker', async () => {
  const hosts = workerCounts()

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const { wasm } = yield* compileCellRuntime
      const workers = new Map<ThreadId, number>()
      const tools = [{ name: 'read', help: 'read' }]

      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* openCellWorker(
            { wasm, tools, source: '1' },
            workers,
            ThreadId.make('first'),
            new CellStream(),
          )

          worker.accept(yield* worker.receive)

          return worker
        }),
      )

      const next = yield* openCellWorker(
        { wasm, tools, source: 'await tools.read({})' },
        workers,
        ThreadId.make('second'),
        new CellStream(),
      )

      const call = yield* next.receive

      if (call._tag !== 'Call') {
        return yield* Effect.die('Expected a nested call.')
      }

      yield* first.send({ _tag: 'Result', id: call.id, result: { _tag: 'Success', value: 'old' } })

      yield* next.send({ _tag: 'Result', id: call.id, result: { _tag: 'Success', value: 'new' } })

      return next.accept(yield* next.receive)
    }).pipe(
      Effect.scoped,
      Effect.provide(CellWorkerPool.layer),
      Effect.provideService(CellWorkerFactory, hosts.create),
      Effect.timeout('30 seconds'),
    ),
  )

  expect(result).toEqual({ _tag: 'Done', value: 'new' })
  expect(hosts.counts()).toEqual({ started: 1, closed: 1 })
})

test('a dedicated fallback releases the failed idle worker slot before its own scope closes', () =>
  Effect.gen(function* () {
    const idle = yield* Effect.scoped(checkoutCellWorker(true))
    const closed = yield* Deferred.make<void>()

    idle.worker.addEventListener('close', () => Deferred.doneUnsafe(closed, Effect.void))

    idle.worker.terminate()

    yield* Deferred.await(closed)

    const fallback = yield* checkoutCellWorker(true)

    expect(idle.pooled).toBe(true)
    expect(fallback.pooled).toBe(false)

    for (let index = 0; index < 8; index++) {
      const lease = yield* checkoutCellWorker(true)

      expect(lease.pooled).toBe(true)
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(CellWorkerPool.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('an unused worker closes before its service and a later cell starts a replacement', async () => {
  const hosts = workerCounts()

  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      yield* execute('first', '1')

      const active = hosts.counts()

      yield* TestClock.adjust('10 seconds')

      yield* hosts.firstClose

      const expired = hosts.counts()
      const next = yield* execute('second', '2')

      return { active, expired, next }
    }).pipe(
      Effect.provide(cellsLayer),
      Effect.provideService(CellWorkerFactory, hosts.create),
      Effect.provide(TestClock.layer()),
      Effect.timeout('30 seconds'),
    ),
  )

  expect(observed).toMatchObject({
    active: { started: 1, closed: 0 },
    expired: { started: 1, closed: 1 },
    next: { state: { _tag: 'Completed', value: '2' } },
  })

  expect(hosts.counts()).toEqual({ started: 2, closed: 2 })
})

test('interrupting a pooled cell retires its worker before a replacement can run', async () => {
  const hosts = workerCounts()
  const thread = ThreadId.make('busy')

  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const { wasm } = yield* compileCellRuntime
      const workers = new Map<ThreadId, number>()

      const warm = yield* Effect.scoped(
        openCellWorker({ wasm, tools: [], source: '2' }, workers, thread, new CellStream()).pipe(
          Effect.flatMap(({ receive, accept }) => Effect.map(receive, accept)),
        ),
      )

      expect(warm).toEqual({ _tag: 'Done', value: '2' })
      expect(hosts.counts()).toEqual({ started: 1, closed: 0 })

      const call = yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* openCellWorker(
            { wasm, tools: [{ name: 'wait', help: 'wait' }], source: 'await tools.wait({})' },
            workers,
            thread,
            new CellStream(),
          )

          const pending = yield* worker.receive

          expect(hosts.counts()).toEqual({ started: 1, closed: 0 })

          return pending
        }),
      )

      const interrupted = hosts.counts()

      const replacement = yield* openCellWorker(
        { wasm, tools: [], source: '3' },
        workers,
        thread,
        new CellStream(),
      )

      return { call, interrupted, next: replacement.accept(yield* replacement.receive) }
    }).pipe(
      Effect.scoped,
      Effect.provide(CellWorkerPool.layer),
      Effect.provideService(CellWorkerFactory, hosts.create),
      Effect.timeout('30 seconds'),
    ),
  )

  expect(observed).toMatchObject({
    call: { _tag: 'Call', name: 'wait' },
    interrupted: { started: 1, closed: 1 },
    next: { _tag: 'Done', value: '3' },
  })

  expect(hosts.counts()).toEqual({ started: 2, closed: 2 })
})
