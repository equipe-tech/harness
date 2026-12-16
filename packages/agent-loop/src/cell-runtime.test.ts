import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Scope } from 'effect'

import { CellOutput } from './cell-output.ts'
import type { HostMessage } from './cell-protocol.ts'
import { CellWorkerFactory, compileCellRuntime, openCellWorker } from './cell-runtime.ts'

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
            new CellOutput(),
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
          yield* open(openCellWorker(pending, workers, thread, new CellOutput()))
        }

        const saturated = yield* Effect.result(
          open(openCellWorker(pending, workers, thread, new CellOutput())),
        )

        const other = yield* open(
          openCellWorker(
            { wasm, source: '6 * 7', tools: [] },
            workers,
            ThreadId.make('other'),
            new CellOutput(),
          ),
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
          text("first");
          text("x".repeat(1048500));
          text("before");
          await pending;
          ({ toJSON() { text("rendered"); return 7 } })
        `

        const suspended = yield* Deferred.make<void>()
        const output: Array<string> = []

        const worker = yield* openCellWorker(
          { wasm, source, tools: [{ name: 'hold', help: '' }] },
          new Map(),
          thread,
          {
            append: ({ text }) => {
              output.push(text.slice(-8))

              if (output.length === 2) {
                Deferred.doneUnsafe(suspended, Effect.void)
              }
            },
          },
        )

        const first = yield* worker.receive

        if (first._tag !== 'Call') {
          return yield* Effect.die('Expected the pending call.')
        }

        yield* Deferred.await(suspended)

        expect(output).toEqual(['first', 'x\nbefore'])

        yield* worker.send({
          _tag: 'Result',
          id: first.id,
          result: { _tag: 'Success', value: null },
        })

        return { message: yield* worker.receive, output }
      }),
    ).pipe(hangGuard),
  )

  expect(result).toEqual({
    message: { _tag: 'Done', value: '7' },
    output: ['first', 'x\nbefore', 'rendered'],
  })
})

test('coalesces huge prints while credit is held without delaying calls or completion', async () => {
  class WithheldCreditWorker extends Worker {
    override postMessage(message: HostMessage) {
      if (message._tag === 'Start') {
        super.postMessage({
          ...message,
          interrupt: new SharedArrayBuffer(message.interrupt.byteLength),
        })
      } else {
        super.postMessage(message)
      }
    }
  }

  const batches: Array<{ bytes: number; truncated: boolean }> = []
  const output = new CellOutput()

  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const wasm = yield* compileCellRuntime

        const source = `
          const large = "ø".repeat(12582912);
          String.prototype.slice = () => large;
          for (let i = 0; i < 6; i++) {
            text(large);
            await tools.hold({});
          }
          text("last");
          42
        `

        const worker = yield* openCellWorker(
          { wasm, source, tools: [{ name: 'hold', help: '' }] },
          new Map(),
          thread,
          {
            append: (batch) => {
              batches.push({
                bytes: Buffer.byteLength(batch.text),
                truncated: batch.truncated === true,
              })

              output.append(batch)
            },
          },
        )

        const calls: Array<number> = []

        while (true) {
          const message = yield* worker.receive

          if (message._tag !== 'Call') {
            return { message, calls }
          }

          calls.push(message.id)

          yield* worker.send({
            _tag: 'Result',
            id: message.id,
            result: { _tag: 'Success', value: null },
          })
        }
      }),
    ).pipe(
      Effect.provideService(CellWorkerFactory, (url) => new WithheldCreditWorker(url)),
      hangGuard,
    ),
  )

  expect(result).toEqual({ message: { _tag: 'Done', value: '42' }, calls: [1, 2, 3, 4, 5, 6] })

  expect(batches).toEqual([
    { bytes: 1_048_576, truncated: true },
    { bytes: 1_048_575, truncated: true },
  ])

  expect(output.drain()?.text).toMatch(
    /^ø+\n\[Cell output omitted at the retention limit\.\]\nø+\nlast$/,
  )
})
