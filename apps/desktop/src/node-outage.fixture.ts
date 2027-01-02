import type { DesktopNodeState } from '@harness/contracts/desktop-nodes'
import { Clock, Deferred, Duration, Effect, Queue } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const backoff = new Set([400, 800, 1600, 3200, 6400, 12_800, 15_000])

export const clockWith = (clock: Clock.Clock, changes: Partial<Clock.Clock>): Clock.Clock => ({
  currentTimeMillis: clock.currentTimeMillis,
  currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
  currentTimeNanos: clock.currentTimeNanos,
  currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
  monotonicTimeNanos: clock.monotonicTimeNanos,
  monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
  sleep: (delay) => clock.sleep(delay),
  ...changes,
})

export const settled = (states: Queue.Queue<DesktopNodeState>) =>
  Queue.take(states).pipe(
    Effect.repeat({ until: ({ state }) => state !== 'Connecting' && state !== 'Reconnecting' }),
  )

export const outage = Effect.fnUntraced(function* (socket: string) {
  const clock = yield* Clock.Clock
  const spent = yield* Deferred.make<void>()
  let diagnostic: string | undefined
  let refused = 0
  let limit = Number.POSITIVE_INFINITY
  let dials = 0

  const observe = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
    ChildProcessSpawner.make((command) => {
      const target =
        command._tag === 'StandardCommand' &&
        command.args.some((arg) => String(arg).includes(socket))

      if (!target) {
        return spawner.spawn(command)
      }

      dials += 1

      if (diagnostic === undefined) {
        return spawner.spawn(command)
      }

      const line = diagnostic

      refused += 1

      const last = refused === 8

      if (refused === limit) {
        diagnostic = undefined
      }

      return spawner
        .spawn(
          ChildProcess.make('/bin/sh', ['-c', 'printf "%s\n" "$1" >&2; exit 255', 'ssh', line], {
            detached: false,
          }),
        )
        .pipe(
          Effect.tap(() =>
            last ? Effect.addFinalizer(() => Deferred.succeed(spent, undefined)) : Effect.void,
          ),
        )
    })

  const withoutBackoff = clockWith(clock, {
    sleep: (delay) =>
      diagnostic !== undefined && backoff.has(Duration.toMillis(delay))
        ? Effect.void
        : clock.sleep(delay),
  })

  return {
    attach: <A, E, R>(desktop: Effect.Effect<A, E, R>) =>
      desktop.pipe(
        Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, observe),
        Effect.provideService(Clock.Clock, withoutBackoff),
      ),
    fail: (line = 'Connection refused', times = Number.POSITIVE_INFINITY) => {
      diagnostic = line

      limit = times

      refused = 0
    },
    restore: () => {
      diagnostic = undefined
    },
    spent: Deferred.await(spent),
    dials: () => dials,
  }
})
