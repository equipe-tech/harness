import type { ThreadId } from '@harness/contracts/ids'
import { Data, Deferred, Effect } from 'effect'
import type { Fiber, Scope } from 'effect'

export class ThreadLockError extends Data.TaggedError('ThreadLockError')<{
  readonly threadId: ThreadId
  readonly reason: 'Busy' | 'Unavailable'
}> {
  override get message() {
    return this.reason === 'Busy'
      ? `Thread ${this.threadId} is already in use.`
      : `Could not take ownership of thread ${this.threadId}.`
  }
}

export type ThreadOwner = {
  readonly trackRun: <A, E, R>(
    run: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ThreadLockError, R>
}

export type ThreadAuthority = {
  readonly withOwnership: <A, E, R>(
    id: ThreadId,
    use: (owner: ThreadOwner) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ThreadLockError, R>
  readonly isLive: (id: ThreadId) => Effect.Effect<boolean>
  readonly running: ReadonlySet<ThreadId>
  readonly revision: number
}

type Lease = {
  readonly fiber: Fiber.Fiber<unknown, unknown>
  readonly settled: Deferred.Deferred<void>
}

const refuse = (threadId: ThreadId, reason: ThreadLockError['reason']) =>
  Effect.fail(new ThreadLockError({ threadId, reason }))

const interruptOthers = (leases: ReadonlyArray<Lease>) =>
  Effect.withFiber((current) => {
    const others = leases.filter(({ fiber }) => fiber !== current)

    for (const { fiber } of others) {
      fiber.interruptUnsafe(current.id)
    }

    return Effect.forEach(others, ({ settled }) => Deferred.await(settled), { discard: true })
  })

export const makeThreadAuthority: Effect.Effect<ThreadAuthority, never, Scope.Scope> = Effect.gen(
  function* () {
    const leases = new Map<ThreadId, Lease>()
    const running = new Set<ThreadId>()
    let revision = 0
    let closed = false

    const claim = (id: ThreadId) =>
      Effect.withFiber<Lease, ThreadLockError>((fiber) => {
        if (closed) {
          return refuse(id, 'Unavailable')
        }

        if (leases.has(id)) {
          return refuse(id, 'Busy')
        }

        const lease: Lease = { fiber, settled: Deferred.makeUnsafe<void>() }

        leases.set(id, lease)

        return Effect.succeed(lease)
      })

    const release = (id: ThreadId, lease: Lease) =>
      Effect.suspend(() => {
        leases.delete(id)

        return Deferred.succeed(lease.settled, undefined)
      })

    const beginRun = (id: ThreadId, lease: Lease) =>
      Effect.withFiber<void, ThreadLockError>((fiber) => {
        if (closed || leases.get(id) !== lease || fiber !== lease.fiber) {
          return refuse(id, 'Unavailable')
        }

        if (running.has(id)) {
          return refuse(id, 'Busy')
        }

        running.add(id)

        revision++

        return Effect.void
      })

    const endRun = (id: ThreadId) =>
      Effect.sync(() => {
        running.delete(id)

        revision++
      })

    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        closed = true

        return interruptOthers([...leases.values()])
      }),
    )

    return {
      withOwnership: (id, use) =>
        Effect.acquireUseRelease(
          claim(id),
          (lease) =>
            use({
              trackRun: (run) =>
                Effect.acquireUseRelease(
                  beginRun(id, lease),
                  () => run,
                  () => endRun(id),
                ),
            }),
          (lease) => release(id, lease),
        ),
      isLive: (id) => Effect.sync(() => running.has(id)),
      running,
      get revision() {
        return revision
      },
    }
  },
)
