import type { CellWorkerShutdown } from '@harness/contracts/thread-event'
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Pool,
  Scope,
  Semaphore,
} from 'effect'

import { ToolFailure } from './tool-registry.ts'

const workerUrl = new URL('./cell-worker.ts', import.meta.url)
const closeGrace = '250 millis'
const burstWindowNs = 250_000_000n
const minWaitNs = 1_000_000n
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

type StartPermit = { readonly releaseAt: bigint }

type StartWaiter = { readonly wake: Deferred.Deferred<void>; active: boolean }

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

const makeStartPacer = () => {
  const permits = new Set<StartPermit>()
  const waiters = new Set<StartWaiter>()

  const prune = (now: bigint) => {
    for (const permit of permits) {
      if (permit.releaseAt <= now) {
        permits.delete(permit)
      }
    }
  }

  const earliest = (fallback: bigint) => {
    let min: bigint | undefined

    for (const permit of permits) {
      if (min === undefined || permit.releaseAt < min) {
        min = permit.releaseAt
      }
    }

    return min ?? fallback
  }

  const wakeNext = () => {
    for (const waiter of waiters) {
      waiters.delete(waiter)

      if (waiter.active) {
        waiter.active = false

        Deferred.doneUnsafe(waiter.wake, Effect.void)

        return
      }
    }
  }

  const retireWaiter = (waiter: StartWaiter, interrupted: boolean) => {
    waiters.delete(waiter)

    const wasActive = waiter.active

    waiter.active = false

    if (interrupted && !wasActive) {
      wakeNext()
    }
  }

  return Effect.gen(function* () {
    const clock = yield* Clock.Clock

    while (true) {
      const now = clock.monotonicTimeNanosUnsafe()

      prune(now)

      if (permits.size < concurrentStarts) {
        const permit: StartPermit = { releaseAt: now + burstWindowNs }

        permits.add(permit)

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (permits.delete(permit)) {
              wakeNext()
            }
          }),
        )

        return
      }

      const remaining = earliest(now + minWaitNs) - now
      const wait = Duration.nanos(remaining > 0n ? remaining : minWaitNs)
      const waiter: StartWaiter = { wake: Deferred.makeUnsafe(), active: true }

      waiters.add(waiter)

      yield* Effect.raceFirst(Deferred.await(waiter.wake), Effect.sleep(wait)).pipe(
        Effect.onInterrupt(() => Effect.sync(() => retireWaiter(waiter, true))),
        Effect.ensuring(Effect.sync(() => retireWaiter(waiter, false))),
      )
    }
  })
}

const make = Effect.gen(function* () {
  const factory = yield* CellWorkerFactory
  const takeStartPermit = makeStartPacer()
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
    yield* takeStartPermit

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
      if (host.configuredWasm === wasm && host.configuredCatalog === catalog) {
        return false
      }

      host.configuredWasm = wasm
      host.configuredCatalog = catalog

      return true
    },
    healthy: () => available(host),
    close: close(host),
  }
})
