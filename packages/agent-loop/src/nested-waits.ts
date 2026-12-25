import { Clock, Context, Deferred, Duration, Effect } from 'effect'

const defaultYield = Duration.seconds(10)
const nestedWaitLimit = Duration.minutes(4)
const unreadLimit = Duration.seconds(30)
const settleMargin = Duration.toNanosUnsafe(Duration.seconds(1))

type KeepCellObserved = <A, E, R>(
  milliseconds: number,
  wait: Effect.Effect<A, E, R>,
) => Effect.Effect<A, E, R>

export const KeepCellObserved = Context.Reference<KeepCellObserved>(
  '@harness/agent-loop/KeepCellObserved',
  { defaultValue: () => (_milliseconds, wait) => wait },
)

export class NestedWaits {
  private readonly active = new Set<{ readonly end: bigint }>()
  private lastEnd: bigint | undefined
  private ended = Deferred.makeUnsafe<void>()

  readonly keepObserved: KeepCellObserved = (milliseconds, wait) =>
    Clock.clockWith((clock) => {
      const now = () => clock.monotonicTimeNanosUnsafe()
      const entry = { end: now() + Duration.toNanosUnsafe(Duration.millis(milliseconds)) }

      this.active.add(entry)

      return wait.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            this.active.delete(entry)

            this.lastEnd = now()

            Deferred.doneUnsafe(this.ended, Effect.void)

            this.ended = Deferred.makeUnsafe()
          }),
        ),
      )
    })

  private latestEnd() {
    let latest = this.lastEnd

    for (const { end } of this.active) {
      latest = latest === undefined || end > latest ? end : latest
    }

    return latest
  }

  readonly defaultYield = (unread: Effect.Effect<void>) =>
    Clock.clockWith((clock) => {
      const limit = clock.monotonicTimeNanosUnsafe() + Duration.toNanosUnsafe(nestedWaitLimit)

      const untilSettled: Effect.Effect<void> = Effect.suspend(() => {
        const latest = this.latestEnd()

        if (latest === undefined) {
          return Effect.void
        }

        const due = latest + settleMargin
        const remaining = (due < limit ? due : limit) - clock.monotonicTimeNanosUnsafe()

        return remaining > 0n
          ? Effect.raceFirst(
              Effect.sleep(Duration.nanos(remaining)),
              Deferred.await(this.ended),
            ).pipe(Effect.andThen(untilSettled))
          : Effect.void
      })

      return Effect.raceFirst(
        Effect.sleep(defaultYield).pipe(Effect.andThen(untilSettled)),
        unread.pipe(Effect.andThen(Effect.sleep(unreadLimit))),
      )
    })
}
