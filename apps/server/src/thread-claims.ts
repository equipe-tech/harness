import type { ThreadId } from '@harness/contracts/ids'
import { ThreadLockError } from '@harness/thread-runtime/thread-runtime'
import type { makeThreadLocks } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'
import type { Fiber } from 'effect'

import type { makeOwnerTurns } from './owner-turns.ts'

export type ThreadClaim = {
  readonly handOver: (owner: Fiber.Fiber<unknown, unknown>) => void
  readonly abandon: () => void
  readonly release: () => boolean
}

const releaseClaim = (threadId: ThreadId, claim: ThreadClaim) =>
  Effect.suspend(() =>
    claim.release()
      ? Effect.void
      : Effect.fail(new ThreadLockError({ threadId, reason: 'Unavailable' })),
  )

export const ownClaimed = <A, E, R>(
  threadId: ThreadId,
  claim: ThreadClaim,
  run: Effect.Effect<A, E, R>,
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(Effect.exit(restore(run)), (exit) =>
      Effect.andThen(releaseClaim(threadId, claim), exit),
    ),
  )

export const makeThreadClaims = (options: {
  readonly storage: { readonly readerIdle: Effect.Effect<boolean> } | undefined
  readonly turns: ReturnType<typeof makeOwnerTurns>
  readonly locks: Pick<Effect.Success<ReturnType<typeof makeThreadLocks>>, 'claim'>
  readonly hasAttempt: (id: ThreadId) => boolean
}) => {
  const { storage, turns, locks, hasAttempt } = options

  const take = (id: ThreadId): ThreadClaim | undefined => {
    const leave = turns.take(id)

    if (!leave) {
      return undefined
    }

    const lock = locks.claim(id)

    if (!lock) {
      leave()

      return undefined
    }

    let held = true
    let handedOver = false

    const release = () => {
      if (!held) {
        return true
      }

      held = false

      const released = lock.release()

      leave()

      return released
    }

    return {
      release,
      handOver: (owner) => {
        handedOver = true

        lock.decide()

        owner.addObserver(release)
      },
      abandon: () => {
        if (!handedOver) {
          release()
        }
      },
    }
  }

  return (id: ThreadId) =>
    storage === undefined || hasAttempt(id)
      ? Effect.succeed(undefined)
      : Effect.map(storage.readerIdle, (idle) => (idle ? take(id) : undefined))
}
