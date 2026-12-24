import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import {
  CellStream,
  CellWorkerFactory,
  compileCellRuntime,
  openCellWorker,
} from './cell-runtime.ts'
import { CellWorkerPool } from './cell-worker-pool.ts'

const openCell = Effect.fnUntraced(function* (source: string) {
  const { wasm } = yield* compileCellRuntime

  return yield* openCellWorker(
    { wasm, source, tools: [{ name: 'read', help: 'read a file' }] },
    new Map(),
    ThreadId.make('isolation'),
    new CellStream(),
  )
})

const reply = (value: string) =>
  ({ _tag: 'Result', id: 1, result: { _tag: 'Success', value } }) as const

const withPool = <A, E>(
  program: (started: () => number) => Effect.Effect<A, E, CellWorkerPool>,
): Promise<A> => {
  let started = 0

  return Effect.runPromise(
    program(() => started).pipe(
      Effect.provide(CellWorkerPool.layer),
      Effect.provideService(CellWorkerFactory, (url) => {
        started++

        return new Worker(url, { smol: true })
      }),
      Effect.timeout('30 seconds'),
    ),
  )
}

const firstCall = {
  _tag: 'Call',
  id: 1,
  line: 1,
  name: 'read',
  arguments: { path: 'first' },
} as const

const nextCall = {
  _tag: 'Call',
  id: 1,
  line: 1,
  name: 'read',
  arguments: { path: 'next' },
} as const

const nextSource = [
  'const answer = await tools.read({path:"next"});',
  '[answer, typeof leaked, typeof [].leaked, typeof load("stale"), JSON.stringify(1)]',
].join('\n')

const nextDone = {
  _tag: 'Done',
  value: '["next","undefined","undefined","undefined","1"]',
} as const

const runNext = Effect.scoped(
  Effect.gen(function* () {
    const cell = yield* openCell(nextSource)
    const call = yield* cell.receive

    yield* cell.send(reply('next'))

    return [call, cell.accept(yield* cell.receive)]
  }),
)

test('a reused worker gives the next cell fresh globals, values and replies when call ids repeat', async () => {
  const observed = await withPool((started) =>
    Effect.gen(function* () {
      const [first, messages] = yield* Effect.scoped(
        Effect.gen(function* () {
          const cell = yield* openCell(
            [
              'const answer = await tools.read({path:"first"});',
              'globalThis.leaked = () => answer;',
              'Array.prototype.leaked = answer;',
              'JSON.stringify = () => answer;',
              'store("stale", 1);',
              'answer',
            ].join('\n'),
          )

          const call = yield* cell.receive

          yield* cell.send(reply('first'))

          return [cell, [call, cell.accept(yield* cell.receive)]] as const
        }),
      )

      const next = yield* Effect.scoped(
        Effect.gen(function* () {
          const cell = yield* openCell(nextSource)
          const call = yield* cell.receive

          yield* first.send(reply('late'))

          yield* cell.send(reply('next'))

          return [call, cell.accept(yield* cell.receive)]
        }),
      )

      return { messages, next, started: started() }
    }),
  )

  expect(observed).toEqual({
    messages: [firstCall, { _tag: 'Done', value: 'first', writes: [['stale', '1']] }],
    next: [nextCall, nextDone],
    started: 1,
  })
})

test('the cell after a cancelled one runs on a new worker without its values or late reply', async () => {
  const observed = await withPool((started) =>
    Effect.gen(function* () {
      const [cancelled, call] = yield* Effect.scoped(
        Effect.gen(function* () {
          const cell = yield* openCell('store("stale", 1); await tools.read({path:"first"})')

          return [cell, yield* cell.receive] as const
        }),
      )

      yield* cancelled.send(reply('late'))

      return { call, next: yield* runNext, started: started() }
    }),
  )

  expect(observed).toEqual({ call: firstCall, next: [nextCall, nextDone], started: 2 })
})

test('a cell that fails after dispatching a tool reports one failure and never dispatches it again', async () => {
  const observed = await withPool(() =>
    Effect.gen(function* () {
      const failed = yield* Effect.scoped(
        Effect.gen(function* () {
          const cell = yield* openCell(
            [
              'store("stale", 1); tools.read({path:"first"});',
              'await tools.read({path:"x".repeat(9 * 1024 * 1024)});',
            ].join('\n'),
          )

          const call = yield* cell.receive
          const outcome = yield* cell.receive

          return [call, outcome._tag, 'writes' in outcome]
        }),
      )

      return { failed, next: yield* runNext }
    }),
  )

  expect(observed).toEqual({ failed: [firstCall, 'Error', false], next: [nextCall, nextDone] })
})
