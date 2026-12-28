import { expect, test } from 'bun:test'

import { CellId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Exit, Fiber, Latch, Layer, Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { playCell } from './cell-playback.ts'
import type { CellTool, HostMessage } from './cell-protocol.ts'
import {
  CellStream,
  CellWorkerFactory,
  compileCellRuntime,
  openCellWorker,
} from './cell-runtime.ts'
import { CellWorkerPool, checkoutCellWorker } from './cell-worker-pool.ts'
import { CodeModeCells } from './code-mode-cells.ts'
import type { Cell } from './code-mode-cells.ts'
import { NestedWaits } from './nested-waits.ts'
import { ThreadStore } from './thread-store.ts'

const workerCounts = () => {
  let started = 0
  let closed = 0
  const sentModules: Array<boolean> = []
  const idle = Latch.makeUnsafe(true)
  const counts = () => ({ started, closed })

  class TrackedWorker extends Worker {
    override postMessage(message: HostMessage) {
      if (message._tag === 'Configure') {
        sentModules.push(message.wasm !== 'Reuse')
      }

      super.postMessage(message)
    }
  }

  const create = (url: URL) => {
    const worker = new TrackedWorker(url, { smol: true })

    started++

    idle.closeUnsafe()

    worker.addEventListener('close', () => {
      closed++

      if (closed === started) {
        idle.openUnsafe()
      }
    })

    return worker
  }

  return {
    create,
    counts,
    sentModules,
    settled: Effect.map(idle.await, counts).pipe(Effect.timeout('30 seconds')),
  }
}

const cellsLayer = CodeModeCells.layer.pipe(
  Layer.provide([ThreadStore.sqlite(':memory:'), CellWorkerPool.layer]),
)

const execute = Effect.fnUntraced(function* (
  name: string,
  source: string,
  tools: ReadonlyArray<CellTool> = [{ name, help: name }],
) {
  const cells = yield* CodeModeCells
  const owner = { threadId: ThreadId.make(name), runId: RunId.make(name) }

  const id = yield* cells.start({
    ...owner,
    source,
    tools,
    toolCallId: ToolCallId.make(name),
    invoke: (_, call) => Effect.succeed({ _tag: 'Completed', content: call.name }),
  })

  return yield* cells.observe(owner, id, { yieldRequested: Effect.never, yieldTimeMs: Infinity })
})

const holdWorkers = Effect.gen(function* () {
  const held = yield* Scope.fork(yield* Effect.scope)

  for (let index = 0; index < 8; index++) {
    yield* Scope.provide(held)(checkoutCellWorker(true))
  }

  return Scope.close(held, Exit.void)
})

test('a queued cell can stop before launch and its successor reuses a released worker', async () => {
  const hosts = workerCounts()

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* compileCellRuntime

      const release = yield* holdWorkers
      const workers = new Map<ThreadId, number>()
      const owner = { threadId: ThreadId.make('queue'), runId: RunId.make('queue') }

      const queue = Effect.fnUntraced(function* (name: string) {
        const cell: Cell = {
          ...owner,
          id: CellId.make(name),
          output: new CellStream(),
          waits: new NestedWaits(),
          stop: Deferred.makeUnsafe(),
          done: Deferred.makeUnsafe(),
          observing: false,
        }

        const input = {
          ...owner,
          toolCallId: ToolCallId.make(name),
          source: '7',
          tools: [],
          invoke: () => Effect.never,
        }

        const fiber = yield* Effect.forkScoped(playCell(cell, input, [], workers), {
          startImmediately: true,
        })

        return { cell, fiber }
      })

      const first = yield* queue('first')
      const next = yield* queue('next')

      yield* TestClock.adjust(0)

      yield* Deferred.succeed(first.cell.stop, 'Terminated')

      yield* TestClock.adjust(0)

      const stopped = first.fiber.pollUnsafe()?._tag
      const waiting = next.fiber.pollUnsafe() === undefined
      const reserved = workers.get(owner.threadId)

      yield* release

      const cancelled = yield* Fiber.join(first.fiber)
      const completed = yield* Fiber.join(next.fiber)

      return { stopped, waiting, reserved, cancelled, completed, remaining: workers.size }
    }).pipe(
      Effect.scoped,
      Effect.provide(CellWorkerPool.layer),
      Effect.provideService(CellWorkerFactory, hosts.create),
      Effect.provide(TestClock.layer()),
      Effect.timeout('30 seconds'),
    ),
  )

  expect(result).toEqual({
    stopped: 'Success',
    waiting: true,
    reserved: 1,
    cancelled: { _tag: 'Interrupted', reason: 'Terminated' },
    completed: { _tag: 'Done', value: '7' },
    remaining: 0,
  })

  expect(await Effect.runPromise(hosts.settled)).toEqual({ started: 8, closed: 8 })
})

test('a suspended pool admits another reusable worker after the burst window', async () => {
  const hosts = workerCounts()

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const release = yield* holdWorkers
      const next = yield* Effect.forkScoped(checkoutCellWorker(true), { startImmediately: true })

      yield* TestClock.adjust('249 millis')

      const pending = next.pollUnsafe() === undefined

      yield* TestClock.adjust('1 milli')

      const admitted = next.pollUnsafe()?._tag

      yield* release

      const { pooled } = yield* Fiber.join(next)

      return { pending, admitted, pooled }
    }).pipe(
      Effect.scoped,
      Effect.provide(CellWorkerPool.layer),
      Effect.provideService(CellWorkerFactory, hosts.create),
      Effect.provide(TestClock.layer()),
      Effect.timeout('30 seconds'),
    ),
  )

  expect(result).toEqual({ pending: true, admitted: 'Success', pooled: true })

  expect(await Effect.runPromise(hosts.settled)).toEqual({ started: 9, closed: 9 })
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

  expect(await Effect.runPromise(hosts.settled)).toEqual({ started: 2, closed: 2 })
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

  expect(await Effect.runPromise(hosts.settled)).toEqual({ started: 1, closed: 1 })
})

test('a pooled worker refreshes help without resending the same module across threads', async () => {
  const hosts = workerCounts()
  const workers = new Map<ThreadId, number>()
  const first = [{ name: 'read', help: 'first' }]
  const second = [{ name: 'read', help: 'second' }]
  const emptyModule = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))
  const source = 'const prior = typeof marker; globalThis.marker = 1; [prior, api("read")]'

  const run = (id: string, wasm: WebAssembly.Module, tools: ReadonlyArray<CellTool>) =>
    Effect.scoped(
      openCellWorker({ wasm, tools, source }, workers, ThreadId.make(id), new CellStream()).pipe(
        Effect.flatMap(({ receive, accept }) => Effect.map(receive, accept)),
      ),
    )

  const results = await Effect.runPromise(
    Effect.gen(function* () {
      const { wasm } = yield* compileCellRuntime

      return [
        yield* run('first', wasm, first),
        yield* run('second', wasm, second),
        yield* run('third', emptyModule, second),
      ]
    }).pipe(
      Effect.provide(CellWorkerPool.layer),
      Effect.provideService(CellWorkerFactory, hosts.create),
      Effect.timeout('30 seconds'),
    ),
  )

  expect(results).toMatchObject([
    { _tag: 'Done', value: '["undefined","first"]' },
    { _tag: 'Done', value: '["undefined","second"]' },
    { _tag: 'Error' },
  ])

  expect(hosts.sentModules).toEqual([true, false, true])

  expect(await Effect.runPromise(hosts.settled)).toEqual({ started: 1, closed: 1 })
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

    for (let index = 0; index < 16; index++) {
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

      const expired = yield* hosts.settled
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

  expect(await Effect.runPromise(hosts.settled)).toEqual({ started: 2, closed: 2 })
})

test('resets prototypes, randomness, and oversized linear memory cleanly across reused worker sessions', async () => {
  const hosts = workerCounts()
  const sharedTools = [{ name: 'shared', help: 'shared' }]

  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* execute(
        'shared',
        `
        Object.prototype.leaked = 1;
        String.prototype.slice = () => "hacked";
        globalThis.leaked = 2;
        Promise.resolve().then(() => { globalThis.late = 3 });
        [Math.random(), Math.random(), Math.random()]
        `,
        sharedTools,
      )

      const second = yield* execute(
        'shared',
        `
        [
          Object.prototype.leaked === undefined,
          "abc".slice(0, 1),
          typeof leaked,
          typeof late,
          Math.random.name,
          Math.random.length,
          [Math.random(), Math.random(), Math.random()]
        ]
        `,
        sharedTools,
      )

      const heavy = yield* execute(
        'shared',
        'new Uint8Array(6 * 1024 * 1024).byteLength',
        sharedTools,
      )

      const afterHeavy = yield* execute(
        'shared',
        `
        let oom = false;
        try { new ArrayBuffer(64 * 1024 * 1024) } catch { oom = true }
        [oom, await tools.shared({})]
        `,
        sharedTools,
      )

      return {
        first,
        second,
        heavy,
        afterHeavy,
        counts: hosts.counts(),
        configured: hosts.sentModules.length,
      }
    }).pipe(
      Effect.provide(cellsLayer),
      Effect.provideService(CellWorkerFactory, hosts.create),
      Effect.timeout('30 seconds'),
    ),
  )

  expect(observed.counts).toEqual({ started: 1, closed: 0 })
  expect(observed.configured).toBe(1)
  expect(observed.heavy.state).toEqual({ _tag: 'Completed', value: String(6 * 1024 * 1024) })
  expect(observed.afterHeavy.state).toEqual({ _tag: 'Completed', value: '[true,"shared"]' })

  if (
    observed.first.state._tag !== 'Completed' ||
    observed.second.state._tag !== 'Completed' ||
    !observed.first.state.value ||
    !observed.second.state.value
  ) {
    throw new Error('Expected completed cells.')
  }

  const firstSample: ReadonlyArray<number> = JSON.parse(observed.first.state.value)
  const secondValues: ReadonlyArray<unknown> = JSON.parse(observed.second.state.value)
  const secondSample = secondValues[6]

  expect(secondValues.slice(0, 6)).toEqual([true, 'a', 'undefined', 'undefined', 'random', 0])

  expect(firstSample.every((value) => typeof value === 'number' && value >= 0 && value < 1)).toBe(
    true,
  )

  expect(secondSample).not.toEqual(firstSample)

  expect(await Effect.runPromise(hosts.settled)).toEqual({ started: 1, closed: 1 })
})
