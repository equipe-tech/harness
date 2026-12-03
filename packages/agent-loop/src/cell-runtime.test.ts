import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Scope } from 'effect'

import { compileCellRuntime, openCellWorker } from './cell-runtime.ts'

const thread = ThreadId.make('busy-thread')

test('closes the worker and frees its slot after interrupting a busy QuickJS cell', async () => {
  const workers = new Map<ThreadId, Set<Worker>>()

  const occupied = await Effect.runPromise(
    Effect.gen(function* () {
      const wasm = yield* compileCellRuntime
      const closed = yield* Deferred.make<void>()

      yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* openCellWorker(
            { wasm, source: 'tools.enter({}); while (true) {}', tools: ['enter'] },
            workers,
            thread,
          )

          const entered = yield* worker.receive
          const instance = workers.get(thread)?.values().next().value

          if (entered._tag !== 'Call' || !instance) {
            return yield* Effect.die('The busy cell did not send its entry signal.')
          }

          instance.addEventListener('close', () => Deferred.doneUnsafe(closed, Effect.void), {
            once: true,
          })
        }),
      )

      yield* Deferred.await(closed)

      return workers.has(thread)
    }).pipe(Effect.timeout('2 seconds')),
  )

  expect(occupied).toBe(false)
})

test('keeps live workers in one thread from blocking another thread', async () => {
  const workers = new Map<ThreadId, Set<Worker>>()

  const { saturated, result } = await Effect.runPromise(
    Effect.scopedWith((scope) =>
      Effect.gen(function* () {
        const wasm = yield* compileCellRuntime
        const open = Scope.provide(scope)
        const pending = { wasm, source: 'await tools.hold({})', tools: ['hold'] }

        for (let i = 0; i < 8; i++) {
          yield* open(openCellWorker(pending, workers, thread))
        }

        const saturated = yield* Effect.result(open(openCellWorker(pending, workers, thread)))

        const other = yield* open(
          openCellWorker({ wasm, source: '6 * 7', tools: [] }, workers, ThreadId.make('other')),
        )

        return { saturated, result: yield* other.receive }
      }),
    ).pipe(Effect.timeout('2 seconds')),
  )

  expect(saturated).toMatchObject({
    _tag: 'Failure',
    failure: { message: 'No JavaScript cell workers available.' },
  })

  expect(result).toEqual({ _tag: 'Done', value: '42' })
})
