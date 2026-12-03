import { expect, test } from 'bun:test'

import { RunId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Layer } from 'effect'

import { signal, thread } from './agent-loop.fixture.ts'
import { CodeModeCells } from './code-mode-cells.ts'
import { ThreadStore } from './thread-store.ts'

const owner = { threadId: thread, runId: RunId.make('cell-run') }

const withCells = <A, E>(effect: Effect.Effect<A, E, CodeModeCells>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(CodeModeCells.layer.pipe(Layer.provide(ThreadStore.sqlite(':memory:')))),
      Effect.timeout('2 seconds'),
    ),
  )

const observationOptions = { yieldRequested: Effect.never, yieldTimeMs: 10_000 }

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
      ({ moduleLoaded })`),
      )

      return yield* cells.observe(owner, cellId, observationOptions)
    }),
  )

  expect(observation).toMatchObject({
    state: { _tag: 'Completed', value: '{"moduleLoaded":false}' },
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
        tools: ['check'],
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

test('yields a cell with a pending nested call and collects it later', async () => {
  const { first, next, cellId } = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const cellId = yield* cells.start({
        ...start('text("before");\nawait tools.hold({})'),
        tools: ['hold'],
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

  expect(first).toEqual({ cellId, state: { _tag: 'Yielded' }, output: 'before' })
  expect(next).toEqual({ cellId, state: { _tag: 'Completed', value: '17' }, output: '' })
})

test('terminates a cell that enters a busy loop', async () => {
  const { yielded, stopped, subsequent } = await withCells(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const entered = yield* Deferred.make<void>()

      const cellId = yield* cells.start({
        ...start('tools.enter({}); while (true) {}'),
        tools: ['enter'],
        invoke: () => signal(entered).pipe(Effect.as({ _tag: 'Completed', content: null })),
      })

      yield* Deferred.await(entered)

      const yielded = yield* cells.observe(owner, cellId, {
        ...observationOptions,
        yieldTimeMs: 0,
      })

      const stopped = yield* cells.observe(owner, cellId, {
        ...observationOptions,
        terminate: true,
      })

      const next = yield* cells.start(start('6 * 7'))
      const subsequent = yield* cells.observe(owner, next, observationOptions)

      return { yielded, stopped, subsequent }
    }),
  )

  expect(yielded.state).toEqual({ _tag: 'Yielded' })
  expect(stopped.state).toEqual({ _tag: 'Interrupted' })
  expect(subsequent.state).toEqual({ _tag: 'Completed', value: '42' })
})
