import { expect, test } from 'bun:test'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import type { HostMessage, WorkerMessage } from './cell-protocol.ts'
import { CellWorkerFactory } from './cell-runtime.ts'
import { CellWorkerPool } from './cell-worker-pool.ts'
import { CodeModeCells } from './code-mode-cells.ts'
import { ThreadStore } from './thread-store.ts'

const owner = { threadId: ThreadId.make('thread'), runId: RunId.make('run') }
const observe = { yieldRequested: Effect.never, yieldTimeMs: Infinity }

const services = CodeModeCells.layer.pipe(
  Layer.provideMerge([ThreadStore.sqlite(':memory:'), CellWorkerPool.layer]),
)

const start = (source: string) => ({
  ...owner,
  source,
  tools: [],
  toolCallId: ToolCallId.make(source),
  invoke: () => Effect.die('Unexpected nested call'),
})

type Interceptor = (emit: (message: WorkerMessage) => void) => {
  readonly onWorker?: (message: WorkerMessage, forward: () => void) => void
  readonly onHost?: (message: HostMessage, forward: () => void) => void
}

const interceptFirst = (make: Interceptor) => {
  let started = 0

  class FirstWorker extends Worker {
    private readonly hooks: ReturnType<Interceptor>
    private forwarding = false

    constructor(url: URL) {
      super(url, { smol: true })

      this.hooks = make((data) => {
        this.forwarding = true

        try {
          this.dispatchEvent(new MessageEvent('message', { data }))
        } finally {
          this.forwarding = false
        }
      })

      this.addEventListener('message', (event: MessageEvent<WorkerMessage>) => {
        if (this.forwarding || !this.hooks.onWorker) {
          return
        }

        event.stopImmediatePropagation()

        this.hooks.onWorker(event.data, () => {
          this.forwarding = true

          try {
            this.dispatchEvent(new MessageEvent('message', { data: event.data }))
          } finally {
            this.forwarding = false
          }
        })
      })
    }

    override postMessage(message: HostMessage) {
      if (!this.hooks.onHost) {
        super.postMessage(message)

        return
      }

      this.hooks.onHost(message, () => super.postMessage(message))
    }
  }

  const create = (url: URL) => {
    started++

    return started === 1 ? new FirstWorker(url) : new Worker(url, { smol: true })
  }

  return { create, started: () => started }
}

test('a missing stop receipt preserves the completed value and retires the worker', () => {
  const withheld = Deferred.makeUnsafe<void>()

  const hosts = interceptFirst(() => ({
    onWorker: (data, forward) => {
      if (data._tag === 'Stopped') {
        Deferred.doneUnsafe(withheld, Effect.void)
      } else {
        forward()
      }
    },
  }))

  return Effect.gen(function* () {
    const cells = yield* CodeModeCells
    const store = yield* ThreadStore
    const id = yield* cells.start(start('6 * 7'))

    yield* Deferred.await(withheld)

    yield* TestClock.adjust('250 millis')

    const result = yield* cells.observe(owner, id, observe)

    expect(result.state).toEqual({ _tag: 'Completed', value: '42' })

    expect((yield* store.read(owner.threadId)).at(-1)).toMatchObject({
      _tag: 'CellEnded',
      cellId: id,
      status: 'Completed',
      workerShutdown: 'Closed',
    })

    const next = yield* cells.start(start('9'))
    const replacement = yield* cells.observe(owner, next, observe)

    expect(replacement.state).toEqual({ _tag: 'Completed', value: '9' })
    expect(hosts.started()).toBe(2)
  }).pipe(
    Effect.provide(services),
    Effect.provideService(CellWorkerFactory, hosts.create),
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('cancellation retires the worker even if a clean completion arrives after Cancel', () => {
  const ready = Deferred.makeUnsafe<void>()
  const delivered = Deferred.makeUnsafe<void>()

  const hosts = interceptFirst((emit) => {
    const messages: Array<WorkerMessage> = []

    return {
      onWorker: (data) => {
        messages.push(data)

        if (data._tag === 'Stopped' && data.reusable) {
          Deferred.doneUnsafe(ready, Effect.void)
        }
      },
      onHost: (data, forward) => {
        if (data._tag === 'Cancel') {
          for (const message of messages) {
            emit(message)
          }

          Deferred.doneUnsafe(delivered, Effect.void)
        }

        forward()
      },
    }
  })

  return Effect.gen(function* () {
    const cells = yield* CodeModeCells
    const store = yield* ThreadStore
    const id = yield* cells.start(start('6 * 7'))

    yield* Deferred.await(ready)

    yield* cells.closeRun(owner, 'Cancelled')

    expect(Deferred.isDoneUnsafe(delivered)).toBe(true)

    expect((yield* store.read(owner.threadId)).at(-1)).toMatchObject({
      _tag: 'CellEnded',
      cellId: id,
      status: 'Interrupted',
      workerShutdown: 'Closed',
    })

    const next = yield* cells.start(start('7'))
    const result = yield* cells.observe(owner, next, observe)

    expect(result.state).toEqual({ _tag: 'Completed', value: '7' })
    expect(hosts.started()).toBe(2)
  }).pipe(
    Effect.provide(services),
    Effect.provideService(CellWorkerFactory, hosts.create),
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})
