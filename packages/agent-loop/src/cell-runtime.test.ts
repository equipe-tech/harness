import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect } from 'effect'

import type { RetainedText } from './cell-output.ts'
import { workerFlag } from './cell-protocol.ts'
import type { HostMessage, WorkerMessage } from './cell-protocol.ts'
import {
  CellStream,
  CellWorkerFactory,
  compileCellRuntime,
  openCellWorker,
} from './cell-runtime.ts'
import { CellWorkerPool } from './cell-worker-pool.ts'

const hangGuard = Effect.timeout('30 seconds')

const thread = ThreadId.make('busy-thread')

test('closes the worker and frees its slot after interrupting a busy QuickJS cell', async () => {
  const workers = new Map<ThreadId, number>()

  const occupied = await Effect.runPromise(
    Effect.gen(function* () {
      const { wasm } = yield* compileCellRuntime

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
            new CellStream(),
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
  const workers = new Map<ThreadId, number>()
  const heldShutdowns: Array<string> = []
  const overflowShutdowns: Array<string> = []

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { wasm } = yield* compileCellRuntime

        const pending = {
          wasm,
          source: 'await tools.hold({})',
          tools: [{ name: 'hold', help: '' }],
        }

        const second = ThreadId.make('second')

        const held = yield* Effect.forEach(Array.from({ length: 16 }), (_, index) =>
          openCellWorker(
            pending,
            workers,
            index < 8 ? thread : second,
            new CellStream(),
            (status) => heldShutdowns.push(status),
          ),
        )

        const saturated = yield* Effect.result(
          openCellWorker(pending, workers, thread, new CellStream()),
        )

        expect(saturated).toMatchObject({
          _tag: 'Failure',
          failure: { message: 'No JavaScript cell workers available.' },
        })

        const overflow = yield* Effect.scoped(
          openCellWorker(
            { wasm, source: '6 * 7', tools: [] },
            workers,
            ThreadId.make('other'),
            new CellStream(),
            (status) => overflowShutdowns.push(status),
          ).pipe(Effect.flatMap(({ receive, accept }) => Effect.map(receive, accept))),
        )

        expect(overflow).toEqual({ _tag: 'Done', value: '42' })
        expect(overflowShutdowns).toEqual(['Closed'])

        for (const worker of held) {
          const call = yield* worker.receive

          if (call._tag !== 'Call') {
            return yield* Effect.die('Expected a pending call in the saturated thread.')
          }

          yield* worker.send({
            _tag: 'Result',
            id: call.id,
            result: { _tag: 'Success', value: 'released' },
          })

          const done = yield* worker.receive

          expect(done).toEqual({ _tag: 'Done', value: 'released' })

          worker.accept(done)
        }
      }),
    ).pipe(Effect.provide(CellWorkerPool.layer), hangGuard),
  )

  expect(heldShutdowns).toEqual([])
})

test('a rejected pooled start sends the protocol error to the waiting cell', async () => {
  const output = new CellStream()

  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { wasm } = yield* compileCellRuntime

        const worker = yield* openCellWorker(
          { wasm, source: '1', tools: [{ name: '', help: 'invalid' }] },
          new Map(),
          thread,
          output,
        )

        return yield* worker.receive
      }),
    ).pipe(Effect.provide(CellWorkerPool.layer), hangGuard),
  )

  expect(result).toEqual({ _tag: 'Error', message: 'Invalid cell worker message.' })
  expect(output.drain('Collected')).toBeUndefined()
})

test('delivers buffered prints at suspension and again after rendering the final value', async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { wasm } = yield* compileCellRuntime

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

        class RecordingStream extends CellStream {
          override append({ text }: RetainedText) {
            output.push(text.slice(-8))

            if (output.length === 2) {
              Deferred.doneUnsafe(suspended, Effect.void)
            }
          }
        }

        const worker = yield* openCellWorker(
          { wasm, source, tools: [{ name: 'hold', help: '' }] },
          new Map(),
          thread,
          new RecordingStream(),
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

test('flushes one yield through held print credit without flooding the host or losing later output', async () => {
  class RecordingStream extends CellStream {
    notices = 0

    override publish(message: Extract<WorkerMessage, { _tag: 'Yield' }>) {
      this.notices++

      super.publish(message)
    }
  }

  const output = new RecordingStream()

  Atomics.store(output.flag, 0, workerFlag.outputPending)

  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { wasm } = yield* compileCellRuntime

        const source = `
          text("first");
          text("before");
          yield_control();
          for (let i = 0; i < 10000; i++) {
            text("x");
            yield_control();
          }
          17
        `

        const worker = yield* openCellWorker({ wasm, source, tools: [] }, new Map(), thread, output)

        return yield* worker.receive
      }),
    ).pipe(hangGuard),
  )

  expect(result).toEqual({ _tag: 'Done', value: '17' })
  expect(output.notices).toBe(1)
  expect(output.drain('Yielded')).toEqual({ text: 'first\nbefore' })
  expect(output.drain('Collected')).toEqual({ text: 'x\n'.repeat(9999) + 'x' })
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

  class RecordingStream extends CellStream {
    override append(batch: RetainedText) {
      batches.push({
        bytes: Buffer.byteLength(batch.text),
        truncated: batch.truncated === true,
      })

      super.append(batch)
    }
  }

  const output = new RecordingStream()

  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { wasm } = yield* compileCellRuntime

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
          output,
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

  expect(output.drain('Collected')?.text).toMatch(
    /^ø+\n\[Cell output omitted at the retention limit\.\]\nø+\nlast$/,
  )
})

test('retains both UTF-8 ends when collecting across an undelivered yield', () => {
  const stream = new CellStream()

  stream.append({ text: 'before-' + 'é'.repeat(300_000) })

  stream.publish({ _tag: 'Yield', observer: 1 })

  stream.append({ text: '猫'.repeat(200_000) + '-after' })

  const retained = stream.drain('Collected')
  const text = retained?.text ?? ''

  expect(retained?.truncated).toBe(true)
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1_048_576)
  expect(text.startsWith('before-é')).toBe(true)
  expect(text.endsWith('猫-after')).toBe(true)
  expect(text).toContain('\n[Cell output omitted at the retention limit.]\n')
  expect(text).not.toContain('�')
})

test('exits the Bun worker cleanly after sending the result and stop receipt', async () => {
  const { wasm } = await Effect.runPromise(compileCellRuntime)

  const worker = new Worker(new URL('./cell-worker.ts', import.meta.url), { smol: true })
  const messages: Array<WorkerMessage> = []
  const errors: Array<string> = []
  const closed = Deferred.makeUnsafe<number>()

  worker.addEventListener('message', ({ data }: MessageEvent<WorkerMessage>) => messages.push(data))

  worker.addEventListener('error', (event) => {
    event.preventDefault()

    errors.push(event.message)
  })

  worker.addEventListener('close', (event) =>
    Deferred.doneUnsafe(closed, Effect.succeed(event.code)),
  )

  try {
    worker.postMessage({
      _tag: 'Start',
      wasm,
      interrupt: new CellStream().flag.buffer,
      tools: [],
      source: '6 * 7',
    } satisfies HostMessage)

    expect(await Effect.runPromise(Deferred.await(closed).pipe(hangGuard))).toBe(0)

    expect(errors).toEqual([])
    expect(messages).toEqual([{ _tag: 'Done', value: '42' }, { _tag: 'Stopped' }])
  } finally {
    worker.terminate()
  }
})
