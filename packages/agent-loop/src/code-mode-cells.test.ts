import { expect, test } from 'bun:test'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Layer } from 'effect'

import { signal, thread } from './agent-loop.fixture.ts'
import { workerFlag } from './cell-protocol.ts'
import type { HostMessage, WorkerMessage } from './cell-protocol.ts'
import { CellWorkerFactory } from './cell-runtime.ts'
import { CodeModeCells } from './code-mode-cells.ts'
import { ThreadStore, ThreadStoreError } from './thread-store.ts'

const owner = { threadId: thread, runId: RunId.make('cell-run') }

const withCells = <A, E>(
  effect: Effect.Effect<A, E, CodeModeCells>,
  store: Layer.Layer<ThreadStore, ThreadStoreError> = ThreadStore.sqlite(':memory:'),
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(CodeModeCells.layer.pipe(Layer.provide(store))),
      Effect.timeout('30 seconds'),
    ),
  )

const observationOptions = { yieldRequested: Effect.never, yieldTimeMs: Infinity }

const start = (source: string) => ({
  ...owner,
  source,
  toolCallId: ToolCallId.make('exec'),
  tools: [],
  invoke: () => Effect.die('unexpected nested call'),
})

test('runs isolated JavaScript and returns the last expression', async () => {
  const observation = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells

      const cellId = yield* cells.start(
        start(`text([typeof fetch, typeof Bun, typeof process, typeof require]);
      const moduleLoaded = await import('node:fs').then(() => true, () => false);
      ({ moduleLoaded, atomics: 'Atomics' in globalThis, sharedBuffer: 'SharedArrayBuffer' in globalThis })`),
      )

      return yield* cells.observe(owner, cellId, observationOptions)
    }),
  )

  expect(observation).toMatchObject({
    state: {
      _tag: 'Completed',
      value: '{"moduleLoaded":false,"atomics":false,"sharedBuffer":false}',
    },
    output: '["undefined","undefined","undefined","undefined"]',
  })
})

test('rejects allocations above the cell heap limit', async () => {
  const observation = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const cellId = yield* cells.start(start('new ArrayBuffer(64 * 1024 * 1024)'))

      return yield* cells.observe(owner, cellId, observationOptions)
    }),
  )

  expect(observation.state).toMatchObject({ _tag: 'Failed', message: 'out of memory' })
})

test('distinguishes a literal null placeholder from a failed large output conversion', async () => {
  const observed = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells

      const cellId = yield* cells.start(
        start('text("<null>"); const large = "ø".repeat(31 * 1024 * 1024); text(large); "<null>"'),
      )

      return yield* cells.observe(owner, cellId, observationOptions)
    }),
  )

  expect(observed).toMatchObject({
    state: { _tag: 'Completed', value: '<null>' },
    output: '<null>\n[Cell output incomplete: conversion failed.]',
    truncated: true,
  })
})

test('reports the script line when JavaScript throws', async () => {
  const observation = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells

      const cellId = yield* cells.start(
        start('const x = 1;\ntext(x);\nthrow new Error("bad cell");'),
      )

      return yield* cells.observe(owner, cellId, observationOptions)
    }),
  )

  expect(observation).toMatchObject({
    state: { _tag: 'Failed', message: 'bad cell', line: 3 },
    output: '1',
  })
})

test('reports the script line when a nested tool rejects', async () => {
  const observation = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells

      const cellId = yield* cells.start({
        ...start('text("before");\nawait tools.check({});'),
        tools: [{ name: 'check', help: '' }],
        invoke: () => Effect.succeed({ _tag: 'Failed', message: 'invalid argument' }),
      })

      return yield* cells.observe(owner, cellId, observationOptions)
    }),
  )

  expect(observation).toMatchObject({
    state: { _tag: 'Failed', message: 'invalid argument', line: 2 },
    output: 'before',
  })
})

test('reports an oversized host result without sending its value to QuickJS', async () => {
  const observed = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells

      const cellId = yield* cells.start({
        ...start('await tools.read({})'),
        tools: [{ name: 'read', help: '' }],
        invoke: () => Effect.succeed({ _tag: 'Completed', content: '😃'.repeat(1_200_000) }),
      })

      return yield* cells.observe(owner, cellId, observationOptions)
    }),
  )

  expect(observed.state).toMatchObject({
    _tag: 'Failed',
    message: expect.stringContaining('exceeded the cell transport limit'),
  })
})

test('yields a cell with a pending nested call and collects it later', async () => {
  const { first, next, cellId } = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const cellId = yield* cells.start({
        ...start(`
          text("before" + "x".repeat(1048576) + "end");
          const result = await tools.hold({});
          text("after");
          result
        `),
        tools: [{ name: 'hold', help: '' }],
        invoke: () =>
          signal(entered).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ _tag: 'Completed', content: 17 }),
          ),
      })

      yield* Deferred.await(entered)

      const first = yield* cells.observe(owner, cellId, { ...observationOptions, yieldTimeMs: 0 })

      yield* signal(release)

      const next = yield* cells.observe(owner, cellId, observationOptions)

      return { first, next, cellId }
    }),
  )

  expect(first).toEqual({
    cellId,
    state: { _tag: 'Yielded' },
    output: expect.stringMatching(
      /^beforex+\n\[Cell output omitted at the retention limit\.\]\nx+end$/,
    ),
    truncated: true,
  })

  expect(next).toEqual({ cellId, state: { _tag: 'Completed', value: '17' }, output: 'after' })
})

test('bounds images across waits and reports unavailable storage without printing the data', async () => {
  const { first, next } = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const cellId = yield* cells.start({
        ...start(`
          const png = new Uint8Array(2 * 1024 * 1024).subarray(32);
          png.set([137,80,78,71,13,10,26,10]);
          const check = value => {
            try { image(value); return 'accepted' }
            catch (error) { return error.name }
          };
          text([check("data:image/jpeg;base64,iVBORw0KGgo="), check("iVBORw0KGgo!"), check("file.png")]);
          image(png);
          yield_control();
          text([check(png.subarray(0, 33)), check(png.subarray(0, 8))]);
          image("data:image/png;base64,iVBORw0KGgo=");
          await tools.hold({});
          image("iVBORw0KGgo=");
          check("iVBORw0KGgo=")
        `),
        tools: [{ name: 'hold', help: '' }],
        invoke: () =>
          signal(entered).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ _tag: 'Completed', content: null }),
          ),
      })

      yield* Deferred.await(entered)

      const first = yield* cells.observe(owner, cellId, observationOptions)

      yield* signal(release)

      return { first, next: yield* cells.observe(owner, cellId, observationOptions) }
    }),
  )

  expect(first.state).toEqual({ _tag: 'Yielded' })
  expect(first.output).toContain('["TypeError","TypeError","TypeError"]')
  expect(first.imageNotices).toContain('cell-image-1.png')
  expect(first.imageNotices).not.toContain('cell-image-2.png')
  expect(next.output).toContain('["RangeError","accepted"]')

  expect(next.imageNotices?.match(/cell-image-\d.png/g)).toEqual([
    'cell-image-2.png',
    'cell-image-3.png',
    'cell-image-4.png',
  ])

  expect(next.state).toEqual({ _tag: 'Completed', value: 'RangeError' })
  expect(JSON.stringify([first, next])).not.toContain('iVBORw0KGgo')
})

const stepGate = () => {
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  return {
    entered: Deferred.await(entered),
    release: signal(release),
    run: signal(entered).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.as({ _tag: 'Completed', content: 42 } as const),
    ),
  }
}

test('delivers a reserved yield before collecting a terminal result that is already committed', async () => {
  const finished = Deferred.makeUnsafe<void>()

  const observedStore = Layer.effect(
    ThreadStore,
    Effect.map(ThreadStore, (store) => ({
      ...store,
      commitCell: (...args: Parameters<typeof store.commitCell>) =>
        Effect.withFiber((fiber) => {
          fiber.addObserver(() => Deferred.doneUnsafe(finished, Effect.void))

          return store.commitCell(...args)
        }),
    })),
  ).pipe(Layer.provide(ThreadStore.sqlite(':memory:')))

  const observed = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const id = yield* cells.start(start('text("before"); yield_control(); text("after"); 42'))

      yield* Deferred.await(finished)

      const first = yield* cells.observe(owner, id, observationOptions)

      return [first, yield* cells.observe(owner, id, observationOptions)]
    }),
    observedStore,
  )

  expect(observed).toMatchObject([
    { state: { _tag: 'Yielded' }, output: 'before' },
    { state: { _tag: 'Completed', value: '42' }, output: 'after' },
  ])
})

test('only accepted nested calls rearm an empty yield before their replies arrive', async () => {
  const observed = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const first = stepGate()
      const second = stepGate()

      const id = yield* cells.start({
        ...start(`
        const a = tools.step({});
        yield_control();
        await a;
        const b = tools.step({});
        yield_control();
        await b;
        try { await tools.step({ impossible: 1n }) } catch {}
        yield_control();
        42
      `),
        tools: [{ name: 'step', help: '' }],
        invoke: (_, { id }) => (id === 1 ? first.run : second.run),
      })

      const advance = (gate: ReturnType<typeof stepGate>) =>
        cells.observe(owner, id, {
          ...observationOptions,
          yieldRequested: gate.release.pipe(Effect.andThen(Effect.never)),
        })

      yield* first.entered

      yield* cells.observe(owner, id, observationOptions)

      const middle = yield* advance(first)

      yield* second.entered

      return [middle, yield* advance(second)]
    }),
  )

  expect(observed).toMatchObject([
    { state: { _tag: 'Yielded' }, output: '' },
    { state: { _tag: 'Completed', value: '42' }, output: '' },
  ])
})

test('cuts output at an early yield and wakes only an active wait for the next yield', async () => {
  const { first, second, last, cellId } = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const early = stepGate()
      const idle = stepGate()
      const final = stepGate()
      const gates = [early, idle, final]

      const cellId = yield* cells.start({
        ...start(`
          text("one");
          yield_control();
          text("two");
          await tools.step({});
          text("between waits");
          yield_control();
          await tools.step({});
          const last = tools.step({});
          text("three");
          await yield_control();
          const result = await last;
          yield_control();
          text("four");
          result
        `),
        tools: [{ name: 'step', help: '' }],
        invoke: (_, { id }) => gates[id - 1]?.run ?? Effect.die('Unexpected step'),
      })

      yield* early.entered

      const first = yield* cells.observe(owner, cellId, observationOptions)

      yield* early.release

      yield* idle.entered

      const second = yield* cells.observe(owner, cellId, {
        ...observationOptions,
        yieldRequested: idle.release.pipe(Effect.andThen(Effect.never)),
      })

      yield* final.entered

      const last = yield* cells.observe(owner, cellId, {
        ...observationOptions,
        yieldRequested: final.release.pipe(Effect.andThen(Effect.never)),
      })

      return { first, second, last, cellId }
    }),
  )

  expect(first).toEqual({ cellId, state: { _tag: 'Yielded' }, output: 'one' })

  expect(second).toEqual({
    cellId,
    state: { _tag: 'Yielded' },
    output: 'two\nbetween waits\nthree',
  })

  expect(last).toEqual({ cellId, state: { _tag: 'Completed', value: '42' }, output: 'four' })
})

class WithheldPrintWorker extends Worker {
  override postMessage(message: HostMessage) {
    if (message._tag === 'Start') {
      Atomics.store(new Int32Array(message.interrupt), 0, workerFlag.outputPending)
    }

    super.postMessage(message)
  }
}

test('keeps an in-flight yield payload without waking a later wait with its old signal', async () => {
  const delayed = Deferred.makeUnsafe<() => void>()

  class DelayedWorker extends WithheldPrintWorker {
    constructor(url: URL) {
      super(url)

      this.addEventListener('message', (event: MessageEvent<WorkerMessage>) => {
        if (event.data._tag === 'Yield' && !Deferred.isDoneUnsafe(delayed)) {
          event.stopImmediatePropagation()

          Deferred.doneUnsafe(
            delayed,
            Effect.succeed(() => {
              this.dispatchEvent(new MessageEvent('message', { data: event.data }))
            }),
          )
        }
      })
    }
  }

  const { first, next } = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const release = yield* Deferred.make<void>()

      const cellId = yield* cells.start({
        ...start('text("late"); yield_control(); await tools.step({}); text("final"); 23'),
        tools: [{ name: 'step', help: '' }],
        invoke: () => Deferred.await(release).pipe(Effect.as({ _tag: 'Completed', content: null })),
      })

      const deliver = yield* Deferred.await(delayed)

      const first = yield* cells.observe(owner, cellId, {
        ...observationOptions,
        yieldRequested: Effect.void,
      })

      const next = yield* cells.observe(owner, cellId, {
        ...observationOptions,
        yieldRequested: Effect.sync(deliver).pipe(
          Effect.andThen(signal(release)),
          Effect.andThen(Effect.never),
        ),
      })

      return { first, next }
    }).pipe(Effect.provideService(CellWorkerFactory, (url) => new DelayedWorker(url))),
  )

  expect(first).toMatchObject({ state: { _tag: 'Yielded' }, output: '' })
  expect(next).toMatchObject({ state: { _tag: 'Completed', value: '23' }, output: 'late\nfinal' })
})

test('collects buffered prints when a terminating wait interrupts synchronous computation', async () => {
  const stopped = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const entered = yield* Deferred.make<void>()

      const cellId = yield* cells.start({
        ...start(`
          text("first");
          yield_control();
          text("x".repeat(1048500));
          text("latest");
          tools.enter({});
          while (true) {}
        `),
        tools: [{ name: 'enter', help: '' }],
        invoke: () => signal(entered).pipe(Effect.andThen(Effect.never)),
      })

      yield* Deferred.await(entered)

      return yield* cells.observe(owner, cellId, { ...observationOptions, terminate: true })
    }).pipe(Effect.provideService(CellWorkerFactory, (url) => new WithheldPrintWorker(url))),
  )

  expect(stopped.state).toEqual({ _tag: 'Interrupted', reason: 'Terminated' })
  expect(stopped.output).toMatch(/^first\nx{1048500}\nlatest$/)
  expect(stopped.truncated).toBeUndefined()
})

test('reports incomplete output if the worker closes without acknowledging a flush', async () => {
  class AbruptWorker extends Worker {
    override postMessage(message: HostMessage) {
      if (message._tag === 'Start') {
        super.postMessage(message)
      } else if (message._tag === 'Cancel') {
        super.terminate()
      }
    }
  }

  const stopped = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const entered = yield* Deferred.make<void>()

      const cellId = yield* cells.start({
        ...start('text("first"); await tools.enter({})'),
        tools: [{ name: 'enter', help: '' }],
        invoke: () => signal(entered).pipe(Effect.andThen(Effect.never)),
      })

      yield* Deferred.await(entered)

      return yield* cells.observe(owner, cellId, { ...observationOptions, terminate: true })
    }).pipe(Effect.provideService(CellWorkerFactory, (url) => new AbruptWorker(url))),
  )

  expect(stopped).toMatchObject({
    state: { _tag: 'Interrupted', reason: 'Terminated' },
    output: 'first\n[Cell output incomplete: worker did not flush.]',
    truncated: true,
  })
})

test('waits for nested cleanup when terminating, even with zero yield time', async () => {
  const { stopped, competing, preempted } = await withCells(
    Effect.scoped(
      Effect.gen(function* () {
        const cells = yield* CodeModeCells
        const entered = yield* Deferred.make<void>()
        const cleaning = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const preempted = yield* Deferred.make<void>()

        const cellId = yield* cells.start({
          ...start('await tools.hold({})'),
          tools: [{ name: 'hold', help: '' }],
          invoke: () =>
            signal(entered).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                signal(cleaning).pipe(Effect.andThen(Deferred.await(release))),
              ),
            ),
        })

        yield* Deferred.await(entered)

        const termination = yield* cells
          .observe(owner, cellId, {
            yieldTimeMs: 0,
            yieldRequested: signal(preempted).pipe(Effect.asVoid),
            terminate: true,
          })
          .pipe(Effect.forkScoped)

        yield* Deferred.await(cleaning)

        const competing = yield* Effect.result(
          cells.observe(owner, cellId, { ...observationOptions, yieldTimeMs: 0 }),
        )

        yield* signal(release)

        const stopped = yield* Fiber.join(termination)

        return { stopped, competing, preempted: Deferred.isDoneUnsafe(preempted) }
      }),
    ),
  )

  expect(stopped.state).toEqual({ _tag: 'Interrupted', reason: 'Terminated' })
  expect(preempted).toBe(false)

  expect(competing).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'ToolFailure',
      message: expect.stringContaining('already has an active observer'),
    },
  })
})

test('lets in-flight nested calls settle before a cancel closes their cell', async () => {
  const observed = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      const settled: Array<string> = []

      yield* cells.start({
        ...start('await tools.hold({})'),
        tools: [{ name: 'hold', help: '' }],
        invoke: () =>
          signal(entered).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.sync(() => settled.push('returned'))),
            Effect.onInterrupt(() =>
              Effect.sync(() => settled.push('interrupted')).pipe(
                Effect.andThen(signal(interrupted)),
              ),
            ),
            Effect.as({ _tag: 'Completed', content: 'session' } as const),
          ),
      })

      yield* Deferred.await(entered)

      const closing = yield* Effect.forkChild(cells.closeRun(owner, 'Cancelled'), {
        startImmediately: true,
      })

      yield* Effect.yieldNow.pipe(
        Effect.repeat({ times: 100, while: () => !Deferred.isDoneUnsafe(interrupted) }),
      )

      yield* signal(release)

      yield* Fiber.join(closing)

      return settled
    }),
  )

  expect(observed).toEqual(['returned'])
})

test('does not report completion if the terminal event cannot be committed', async () => {
  const store = Layer.effect(
    ThreadStore,
    Effect.map(ThreadStore, (store) => ({
      ...store,
      commitCell: () =>
        Effect.fail(
          new ThreadStoreError({ operation: 'append', cause: 'Refused terminal event.' }),
        ),
    })),
  ).pipe(Layer.provide(ThreadStore.sqlite(':memory:')))

  const observed = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const cellId = yield* cells.start(start('6 * 7'))

      return yield* Effect.result(cells.observe(owner, cellId, observationOptions))
    }),
    store,
  )

  expect(observed).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ToolFailure' } })
})

test('keeps uncollected cells in one thread from blocking another thread', async () => {
  const other = { ...owner, threadId: ThreadId.make('other-thread') }

  const { saturated, observed } = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells

      for (let i = 0; i < 64; i++) {
        yield* cells.start(start('1'))
      }

      const saturated = yield* Effect.result(cells.start(start('2')))
      const next = yield* cells.start({ ...start('6 * 7'), ...other })

      return { saturated, observed: yield* cells.observe(other, next, observationOptions) }
    }),
  )

  expect(saturated).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ToolFailure' } })
  expect(observed.state).toEqual({ _tag: 'Completed', value: '42' })
})

test('drains accepted calls without dispatching new ones when the worker finishes during cancellation', async () => {
  const closed = Deferred.makeUnsafe<void>()
  const messages: Array<WorkerMessage | 'closed'> = []

  const observed = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const events: Array<string> = []

      yield* cells.start({
        ...start('tools.hold({}); await tools.gate({}); tools.late({}); 42'),
        tools: ['hold', 'gate', 'late'].map((name) => ({ name, help: '' })),
        invoke: (_, { name }) =>
          Effect.gen(function* () {
            events.push(name)

            if (name === 'hold') {
              yield* Deferred.await(closed)

              events.push('settled')
            } else if (name === 'gate') {
              yield* signal(entered)

              yield* Deferred.await(release)
            }

            return { _tag: 'Completed', content: 1 } as const
          }),
      })

      yield* Deferred.await(entered)

      const closing = yield* Effect.forkChild(cells.closeRun(owner, 'Cancelled'), {
        startImmediately: true,
      })

      yield* signal(release)

      yield* Fiber.join(closing)

      return events
    }).pipe(
      Effect.provideService(CellWorkerFactory, (url) => {
        const worker = new Worker(url, { smol: true })

        worker.addEventListener('message', ({ data }: MessageEvent<WorkerMessage>) =>
          messages.push(data),
        )

        worker.addEventListener('close', () => {
          messages.push('closed')

          Deferred.doneUnsafe(closed, Effect.void)
        })

        return worker
      }),
    ),
  )

  expect(messages.slice(-3)).toEqual([{ _tag: 'Done', value: '42' }, { _tag: 'Stopped' }, 'closed'])
  expect(observed).toEqual(['hold', 'gate', 'settled'])
})
