import { Effect, Semaphore } from 'effect'

type Lock = {
  readonly gate: Semaphore.Semaphore
  references: number
}

const locks = new Map<string, Lock>()

export const withFileMutationLocks = <A, E>(
  keys: ReadonlyArray<string>,
  work: Effect.Effect<A, E>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      keys.map((key) => {
        const lock = locks.get(key) ?? { gate: Semaphore.makeUnsafe(1), references: 0 }

        lock.references += 1

        locks.set(key, lock)

        return { key, lock }
      }),
    ),
    (reserved) => reserved.reduceRight((next, { lock }) => lock.gate.withPermit(next), work),
    (reserved) =>
      Effect.sync(() => {
        for (const { key, lock } of reserved) {
          lock.references -= 1

          if (lock.references === 0) {
            locks.delete(key)
          }
        }
      }),
  )
