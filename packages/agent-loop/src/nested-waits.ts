import { Clock, Context, Deferred, Duration, Effect, Latch } from 'effect'

const defaultYield = Duration.seconds(10)
const nestedWaitLimit = Duration.minutes(4)
const unreadLimit = Duration.seconds(30)
const settleMargin = Duration.toNanosUnsafe(Duration.seconds(1))

export const CommandWaitStarted = Context.Reference<Effect.Effect<void>>(
  '@harness/agent-loop/CommandWaitStarted',
  { defaultValue: () => Effect.void },
)

export const ToolWorkStarted = Context.Reference<Effect.Effect<void>>(
  '@harness/agent-loop/ToolWorkStarted',
  { defaultValue: () => Effect.void },
)

export class NestedWaits {
  private working = 0
  private readonly onlyWaiting = Latch.makeUnsafe(false)
  private waiting = 0
  private lastDelivery: bigint | undefined
  private delivered = Deferred.makeUnsafe<void>()

  private readonly update = () => {
    if (this.waiting > 0 && this.working === 0) {
      this.onlyWaiting.openUnsafe()
    } else {
      this.onlyWaiting.closeUnsafe()
    }
  }

  readonly holdUntilDelivered = <A, E, R>(call: Effect.Effect<A, E, R>) =>
    Clock.clockWith((clock) => {
      let started = false
      let working = false

      const work = Effect.sync(() => {
        if (!working && !started) {
          working = true

          this.working++

          this.update()
        }
      })

      const settle = () => {
        if (working) {
          working = false

          this.working--
        }

        this.update()
      }

      const start = Effect.sync(() => {
        if (!started) {
          started = true

          this.waiting++

          settle()
        }
      })

      const deliver = Effect.sync(() => {
        if (started) {
          this.waiting--

          this.lastDelivery = clock.monotonicTimeNanosUnsafe()

          Deferred.doneUnsafe(this.delivered, Effect.void)

          this.delivered = Deferred.makeUnsafe()
        }

        settle()
      })

      return call.pipe(
        Effect.provideService(ToolWorkStarted, work),
        Effect.provideService(CommandWaitStarted, start),
        Effect.ensuring(deliver),
      )
    })

  readonly untilOnlyWaiting = this.onlyWaiting.await

  readonly defaultYield = (unread: Effect.Effect<void>) =>
    Clock.clockWith((clock) => {
      const limit = clock.monotonicTimeNanosUnsafe() + Duration.toNanosUnsafe(nestedWaitLimit)

      const untilSettled: Effect.Effect<void> = Effect.suspend(() => {
        const settled = this.lastDelivery === undefined ? 0n : this.lastDelivery + settleMargin
        const due = this.waiting > 0 || settled > limit ? limit : settled
        const remaining = due - clock.monotonicTimeNanosUnsafe()

        return remaining > 0n
          ? Effect.raceFirst(
              Effect.sleep(Duration.nanos(remaining)),
              Deferred.await(this.delivered),
            ).pipe(Effect.andThen(untilSettled))
          : Effect.void
      })

      return Effect.raceFirst(
        Effect.sleep(defaultYield).pipe(Effect.andThen(untilSettled)),
        unread.pipe(Effect.andThen(Effect.sleep(unreadLimit))),
      )
    })
}
