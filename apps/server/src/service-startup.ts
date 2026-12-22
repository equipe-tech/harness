import { Clock, Duration, Effect, Option } from 'effect'

import { readServerState } from './local-connection.ts'
import { ServiceError } from './service-manager.ts'
import type { userService } from './service-manager.ts'

const pollInterval = Duration.toMillis('150 millis')
const inspectInterval = Duration.toMillis('1 second')
const absenceLimit = Duration.toMillis('30 seconds')
const startupLimit = Duration.toMillis('10 minutes')

const elapsedMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n))

export const stillStarting = () =>
  Effect.fail(
    new ServiceError({
      message:
        'The Harness service is still starting. Check harness service status in a few minutes.',
    }),
  )

const nextPublication = Effect.fnUntraced(function* (
  database: string,
  lastPid: number | undefined,
  inspectAt: number,
) {
  while (true) {
    const state = Option.getOrUndefined(yield* readServerState(database))
    const now = yield* elapsedMillis

    if (now >= inspectAt || state?.pid !== lastPid) {
      return state
    }

    yield* Effect.sleep(Math.min(pollInterval, inspectAt - now))
  }
})

export const waitForServer = Effect.fnUntraced(
  function* (
    manager: Pick<ReturnType<typeof userService>, 'inspect'>,
    database: string,
    previous: number,
  ) {
    const startedAt = yield* elapsedMillis
    let checkedAt = startedAt
    let inspectAt = startedAt
    let lastPublication: number | undefined
    let absent = 0

    while (true) {
      const state = yield* nextPublication(database, lastPublication, inspectAt)
      const { pid } = yield* manager.inspect
      const checked = yield* elapsedMillis

      if (checked - startedAt >= startupLimit) {
        return yield* stillStarting()
      }

      if (pid === 0 || pid === previous) {
        absent += checked - checkedAt
      } else if (state?.pid === pid) {
        return state
      }

      if (absent >= absenceLimit) {
        return yield* new ServiceError({
          message: 'Could not confirm startup. Check harness service status and the server port.',
        })
      }

      lastPublication = state?.pid

      checkedAt = checked

      inspectAt = checked + inspectInterval
    }
  },
  Effect.timeoutOrElse({ duration: startupLimit, orElse: stillStarting }),
)
