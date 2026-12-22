import { Clock, Duration, Effect, Option } from 'effect'

import { readServerState } from './local-connection.ts'
import { ServiceError } from './service-manager.ts'
import type { userService } from './service-manager.ts'

const pollInterval = Duration.millis(150)
const absenceLimit = Duration.toMillis('30 seconds')
const startupLimit = Duration.toMillis('10 minutes')

const elapsedMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n))

export const waitForServer = Effect.fnUntraced(function* (
  manager: Pick<ReturnType<typeof userService>, 'inspect'>,
  database: string,
  previous: number,
) {
  const startedAt = yield* elapsedMillis
  let checkedAt = startedAt
  let absent = 0

  while (true) {
    const { pid } = yield* manager.inspect
    const running = pid !== 0 && pid !== previous
    const state = running ? yield* readServerState(database) : Option.none()

    if (Option.isSome(state) && state.value.pid === pid) {
      return state.value
    }

    const now = yield* elapsedMillis

    absent += running ? 0 : now - checkedAt

    checkedAt = now

    if (absent >= absenceLimit) {
      return yield* new ServiceError({
        message: 'Could not confirm startup. Check harness service status and the server port.',
      })
    }

    if (now - startedAt >= startupLimit) {
      return yield* new ServiceError({
        message:
          'The Harness service is still starting. Check harness service status in a few minutes.',
      })
    }

    yield* Effect.sleep(pollInterval)
  }
})
