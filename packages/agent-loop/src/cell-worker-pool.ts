import type { CellWorkerShutdown } from '@harness/contracts/thread-event'
import { Context, Deferred, Effect, Exit, Layer, Option, Pool, Scope, Semaphore } from 'effect'

import { ToolFailure } from './tool-registry.ts'

const workerUrl = new URL('./cell-worker.ts', import.meta.url)
const closeGrace = '250 millis'
const burstWindow = '250 millis'
const concurrentStarts = 8
const capacity = concurrentStarts * 2

type Factory = (url: URL) => Worker

export const CellWorkerFactory = Context.Reference<Factory>(
  '@harness/agent-loop/CellWorkerFactory',
  { defaultValue: () => (url) => new Worker(url, { smol: true }) },
)

type Host = {
  readonly worker: Worker
  readonly closed: Deferred.Deferred<void>
  failed: boolean
  shutdown?: CellWorkerShutdown
  configuredWasm?: WebAssembly.Module
  configuredCatalog?: number
  nextSession: number
}

type Lease = { host?: Host }

const close = Effect.fnUntraced(function* (host: Host) {
  if (host.shutdown) {
    return host.shutdown
  }

  if (!Deferred.isDoneUnsafe(host.closed)) {
    host.worker.terminate()

    const ended = yield* Deferred.await(host.closed).pipe(Effect.timeoutOption(closeGrace))

    if (Option.isNone(ended)) {
      host.worker.unref()

      host.shutdown = 'Abandoned'

      return host.shutdown
    }
  }

  host.shutdown = 'Closed'

  return host.shutdown
})

const available = (host: Host) =>
  !host.failed && !host.shutdown && !Deferred.isDoneUnsafe(host.closed)

const open = (factory: Factory) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const worker = factory(workerUrl)

        const host: Host = {
          worker,
          closed: Deferred.makeUnsafe(),
          failed: false,
          nextSession: 0,
        }

        worker.addEventListener('close', () => Deferred.doneUnsafe(host.closed, Effect.void), {
          once: true,
        })

        worker.addEventListener('error', (event) => {
          event.preventDefault()

          host.failed = true
        })

        return host
      },
      catch: () => new ToolFailure({ message: 'Could not start a JavaScript cell worker.' }),
    }),
    close,
  )

const make = Effect.gen(function* () {
  const factory = yield* CellWorkerFactory
  const starts = yield* Semaphore.make(concurrentStarts)
  const slots = yield* Semaphore.make(capacity)

  const pool = yield* Pool.makeWithTTL({
    acquire: open(factory),
    min: 0,
    max: capacity,
    timeToLive: '10 seconds',
  })

  const borrow = Effect.gen(function* () {
    const admitted = yield* Effect.acquireRelease(slots.takeIfAvailable(1), (held) =>
      held ? slots.release(1) : Effect.void,
    )

    if (!admitted) {
      return undefined
    }

    const lease: Lease = {}

    yield* Effect.addFinalizer(() =>
      lease.host && !available(lease.host) ? Pool.invalidate(pool, lease.host) : Effect.void,
    )

    lease.host = yield* Pool.get(pool)

    return available(lease.host) ? lease.host : undefined
  })

  const checkout = Effect.gen(function* () {
    const permit = yield* Scope.fork(yield* Effect.scope)

    yield* Scope.provide(permit)(starts.takeScoped(1))

    yield* Effect.forkScoped(Effect.delay(Scope.close(permit, Exit.void), burstWindow), {
      startImmediately: true,
    })

    const scope = yield* Scope.fork(yield* Effect.scope)

    return yield* Scope.provide(borrow, scope).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && exit.value ? Effect.void : Scope.close(scope, exit),
      ),
    )
  })

  return { factory, checkout }
})

export class CellWorkerPool extends Context.Service<CellWorkerPool, Effect.Success<typeof make>>()(
  '@harness/agent-loop/CellWorkerPool',
) {
  static readonly layer = Layer.effect(CellWorkerPool, make)
}

export const checkoutCellWorker = Effect.fnUntraced(function* (reusable: boolean) {
  const factory = yield* CellWorkerFactory
  const pool = Option.getOrUndefined(yield* Effect.serviceOption(CellWorkerPool))

  const borrowed = reusable && pool?.factory === factory ? yield* pool.checkout : undefined

  const host = borrowed ?? (yield* open(factory))

  return {
    worker: host.worker,
    pooled: borrowed !== undefined,
    nextSession: () => ++host.nextSession,
    configure: (wasm: WebAssembly.Module, catalog: number) => {
      const update = host.configuredWasm === wasm ? 'Reuse' : wasm

      if (update === 'Reuse' && host.configuredCatalog === catalog) {
        return undefined
      }

      host.configuredWasm = wasm
      host.configuredCatalog = catalog

      return update
    },
    healthy: () => available(host),
    close: close(host),
  }
})
