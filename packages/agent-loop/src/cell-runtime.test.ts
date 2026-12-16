import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Effect, Scope } from 'effect'

import { compileCellRuntime, openCellWorker } from './cell-runtime.ts'

const hangGuard = Effect.timeout('30 seconds')

const thread = ThreadId.make('busy-thread')

test('closes the worker and frees its slot after interrupting a busy QuickJS cell', async () => {
  const workers = new Map<ThreadId, Set<Worker>>()

  const occupied = await Effect.runPromise(
    Effect.gen(function* () {
      const wasm = yield* compileCellRuntime

      yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* openCellWorker(
            {
              wasm,
              source: 'tools.enter({}); while (true) {}',
              tools: [{ name: 'enter', help: '' }],
            },
            workers,
            thread,
          )

          const entered = yield* worker.receive

          if (entered._tag !== 'Call') {
            return yield* Effect.die('The busy cell did not send its entry signal.')
          }
        }),
      )

      return workers.has(thread)
    }).pipe(hangGuard),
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

        const pending = {
          wasm,
          source: 'await tools.hold({})',
          tools: [{ name: 'hold', help: '' }],
        }

        for (let i = 0; i < 8; i++) {
          yield* open(openCellWorker(pending, workers, thread))
        }

        const saturated = yield* Effect.result(open(openCellWorker(pending, workers, thread)))

        const other = yield* open(
          openCellWorker({ wasm, source: '6 * 7', tools: [] }, workers, ThreadId.make('other')),
        )

        return { saturated, result: yield* other.receive }
      }),
    ).pipe(hangGuard),
  )

  expect(saturated).toMatchObject({
    _tag: 'Failure',
    failure: { message: 'No JavaScript cell workers available.' },
  })

  expect(result).toEqual({ _tag: 'Done', value: '42' })
})

test('delivers buffered prints at suspension and again after rendering the final value', async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const wasm = yield* compileCellRuntime

        const source = `
          const pending = tools.hold({});
          text("x".repeat(1048500));
          text("before");
          await pending;
          ({ toJSON() { text("rendered"); return 7 } })
        `

        const worker = yield* openCellWorker(
          { wasm, source, tools: [{ name: 'hold', help: '' }] },
          new Map(),
          thread,
        )

        const first = yield* worker.receive

        if (first._tag !== 'Call') {
          return yield* Effect.die('Expected the pending call.')
        }

        yield* worker.send({
          _tag: 'Result',
          id: first.id,
          result: { _tag: 'Success', value: null },
        })

        const output: Array<string> = []

        while (true) {
          const message = yield* worker.receive

          if (message._tag !== 'Output') {
            return { message, output }
          }

          output.push(message.text.slice(-8))
        }
      }),
    ).pipe(hangGuard),
  )

  expect(result).toEqual({
    message: { _tag: 'Done', value: '7' },
    output: ['x\nbefore', 'rendered'],
  })
})
