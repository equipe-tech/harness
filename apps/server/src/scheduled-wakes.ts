import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, FiberMap, Schedule } from 'effect'

type ScheduledWake<A> = {
  readonly dueAt: (wake: A) => number
  readonly fire: (wake: A) => Effect.Effect<A | undefined, WorkspaceError>
  readonly abandon: (wake: A) => Effect.Effect<void>
  readonly settled: Effect.Effect<void>
}

const backoff = Schedule.min([Schedule.exponential('1 minute'), Schedule.spaced('15 minutes')])

const longestSleep = 3_600_000

const isTransient = ({ reason }: WorkspaceError) => reason === 'Busy' || reason === 'Unavailable'

const waitUntil = Effect.fnUntraced(function* (dueAt: number) {
  while (true) {
    const remaining = dueAt - (yield* Clock.currentTimeMillis)

    if (remaining <= 0) {
      return
    }

    yield* Effect.sleep(Math.min(remaining, longestSleep))
  }
})

export const makeScheduledWakes = Effect.gen(function* () {
  const timers = yield* FiberMap.make<string>()

  const arm = <A>(key: string, first: A, wake: ScheduledWake<A>) =>
    FiberMap.run(
      timers,
      key,
      Effect.gen(function* () {
        let current: A | undefined = first

        while (current !== undefined) {
          const pending: A = current

          yield* waitUntil(wake.dueAt(pending))

          current = yield* wake.fire(pending).pipe(
            Effect.retry({ schedule: backoff, while: isTransient }),
            Effect.catch(() => Effect.as(wake.abandon(pending), undefined)),
          )
        }

        yield* wake.settled
      }),
    )

  return { arm, disarm: (key: string) => FiberMap.remove(timers, key) }
})
