import { Clock, Duration, Effect, Option, Queue, Schedule } from 'effect'

type Failure = { readonly reason: string }

type Wake = 'Focused' | 'Returned'

export type Supervision<E> = {
  readonly wakes: Queue.Dequeue<Wake>
  readonly retrying: (error: E) => Effect.Effect<void, E>
  readonly exhausted: (error: E) => Effect.Effect<void, E>
  readonly resuming: Effect.Effect<void>
}

type Established = <E>(verify: Effect.Effect<void, E>) => Effect.Effect<never, E>

type Session = { connectedAt?: bigint; verifying: boolean }

const stableAfter = Duration.toNanosUnsafe('1 minute')
const renewalInterval = Duration.toMillis('1 minute')
const longestDelay = Duration.toMillis('15 seconds')
const failureLimit = 8

const backoff = Schedule.min([Schedule.exponential('400 millis'), Schedule.spaced(longestDelay)])

const transient = new Set(['Connection', 'Timeout', 'Unavailable', 'Conflict', 'Storage'])

export const canRetry = ({ reason }: Failure) => transient.has(reason)

export const wakeSignal = Effect.map(Queue.sliding<Wake>(1), (wakes) => ({
  wakes,
  wake: (signal: Wake) => {
    if (signal === 'Returned' || Queue.sizeUnsafe(wakes) === 0) {
      Queue.offerUnsafe(wakes, signal)
    }
  },
}))

const makeLadder = Effect.gen(function* () {
  const start = Schedule.toStep(backoff)
  let step = yield* start
  let failures = 0
  let renewedAt: number | undefined

  const reset = Effect.map(start, (next) => {
    step = next

    failures = 0
  })

  return {
    reset,
    renew: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis

      if (renewedAt !== undefined && Math.abs(now - renewedAt) < renewalInterval) {
        return false
      }

      renewedAt = now

      yield* reset

      return true
    }),
    record: (connected: boolean) => {
      failures = connected ? 0 : failures + 1

      return failures >= failureLimit
    },
    delay: Effect.gen(function* () {
      const [, delay] = yield* Effect.orDie(step(yield* Clock.currentTimeMillis, undefined))

      return delay
    }),
  }
})

const superviseAttempt = Effect.fnUntraced(function* <E extends Failure, R>(
  attempt: (established: Established) => Effect.Effect<never, E, R>,
  wakes: Queue.Dequeue<Wake>,
) {
  const session: Session = { verifying: false }

  const established: Established = (verify) =>
    Effect.gen(function* () {
      session.connectedAt = yield* Clock.monotonicTimeNanos

      yield* Queue.clear(wakes)

      while (true) {
        if ((yield* Queue.take(wakes)) === 'Returned') {
          session.verifying = true

          yield* verify

          session.verifying = false
        }
      }
    })

  const error = yield* Effect.flip(attempt(established))
  const { connectedAt, verifying } = session
  const heldFor = connectedAt === undefined ? 0n : (yield* Clock.monotonicTimeNanos) - connectedAt

  return { error, verifying, connected: connectedAt !== undefined, stable: heldFor >= stableAfter }
})

export const superviseConnection = Effect.fnUntraced(function* <E extends Failure, R>(
  attempt: (established: Established) => Effect.Effect<never, E, R>,
  { wakes, retrying, exhausted, resuming }: Supervision<E>,
) {
  const ladder = yield* makeLadder

  const renewal = Queue.take(wakes).pipe(
    Effect.flatMap((wake) => (wake === 'Returned' ? ladder.renew : Effect.succeed(false))),
    Effect.repeat({ until: (renewed) => renewed }),
  )

  const rest = (delay: Duration.Input) => Effect.timeoutOption(renewal, delay)

  const recall = Effect.fnUntraced(function* (returned: boolean) {
    const spentAt = yield* Clock.currentTimeMillis
    const wake = returned ? 'Returned' : yield* Queue.take(wakes)

    if (wake === 'Returned' && (yield* ladder.renew)) {
      return
    }

    const elapsed = Math.max(0, (yield* Clock.currentTimeMillis) - spentAt)

    yield* rest(Math.max(0, longestDelay - elapsed))
  })

  while (true) {
    const { error, connected, stable, verifying } = yield* superviseAttempt(attempt, wakes)

    if (!canRetry(error)) {
      return yield* Effect.fail(error)
    }

    if (stable) {
      yield* ladder.reset
    }

    if (ladder.record(connected)) {
      const pending = yield* Queue.poll(wakes)

      yield* exhausted(error)

      yield* recall(Option.contains(pending, 'Returned'))

      yield* resuming

      continue
    }

    yield* retrying(error)

    if (!verifying || !(yield* ladder.renew)) {
      yield* rest(yield* ladder.delay)
    }
  }
})
