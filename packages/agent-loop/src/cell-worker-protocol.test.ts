import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { workerFlag } from './cell-protocol.ts'
import { CellStream, compileCellRuntime, openCellWorker } from './cell-runtime.ts'
import { CellWorkerPool } from './cell-worker-pool.ts'

test('the worker binds crossed replies to the original calls and stages only the final value', async () => {
  const output = new CellStream()
  const thread = ThreadId.make('crossed')

  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { wasm } = yield* compileCellRuntime

        const source = [
          'const first = tools.read({path:"one"});',
          'const second = tools.read({path:"two"});',
          'new Date(2026, 0, 1).toString();',
          'text(api("read"));',
          'yield_control();',
          'store("answer", (await first) + (await second));',
          '[load("answer"), typeof exchange, typeof process, typeof require, typeof fetch]',
        ].join('\n')

        const worker = yield* openCellWorker(
          { wasm, source, tools: [{ name: 'read', help: 'read a file' }] },
          new Map(),
          thread,
          output,
        )

        const first = yield* worker.receive

        if (first._tag !== 'Call') {
          return [first]
        }

        const second = yield* worker.receive

        if (second._tag !== 'Call') {
          return [first, second]
        }

        yield* worker.send({ _tag: 'Result', id: 2, result: { _tag: 'Success', value: 'B' } })

        yield* worker.send({ _tag: 'Result', id: 1, result: { _tag: 'Success', value: 'A' } })

        return [first, second, yield* worker.receive]
      }),
    ).pipe(Effect.timeout('30 seconds')),
  )

  expect(observed).toEqual([
    { _tag: 'Call', id: 1, line: 1, name: 'read', arguments: { path: 'one' } },
    { _tag: 'Call', id: 2, line: 2, name: 'read', arguments: { path: 'two' } },
    {
      _tag: 'Done',
      value: '["AB","undefined","undefined","undefined","undefined"]',
      writes: [['answer', '"AB"']],
    },
  ])

  expect(output.drain('Yielded')).toEqual({ text: 'read a file' })
})

test('cancellation drains buffered prints without resuming the guest or accepting its writes', async () => {
  const output = new CellStream()
  const shutdown: Array<string> = []

  Atomics.store(output.flag, 0, workerFlag.outputPending)

  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { wasm } = yield* compileCellRuntime

        const source = [
          'store("staged", 1);',
          'text("a"); text("b");',
          'await tools.read({});',
          'await tools.write({});',
        ].join('\n')

        const worker = yield* openCellWorker(
          {
            wasm,
            source,
            tools: [
              { name: 'read', help: '' },
              { name: 'write', help: '' },
            ],
          },
          new Map(),
          ThreadId.make('cancel'),
          output,
          (status) => shutdown.push(status),
        )

        const call = yield* worker.receive

        if (call._tag !== 'Call') {
          return call
        }

        Atomics.store(output.flag, 0, workerFlag.interrupted)

        yield* worker.send({ _tag: 'Cancel' })

        const terminal = yield* worker.receive

        return { call: call.name, terminal: terminal._tag, writes: 'writes' in terminal }
      }),
    ).pipe(Effect.provide(CellWorkerPool.layer), Effect.timeout('30 seconds')),
  )

  expect(observed).toEqual({ call: 'read', terminal: 'Error', writes: false })

  expect(output.drain('Collected')).toEqual({ text: 'a\nb' })

  expect(shutdown).toEqual(['Closed'])
})
