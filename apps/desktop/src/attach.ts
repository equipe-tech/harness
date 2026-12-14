import { requestPairing } from '@harness/server/local-connection'
import { Effect, Schedule } from 'effect'

export const attach = requestPairing.pipe(
  Effect.retry({
    while: (error) => error._tag === 'ServerNotRunning',
    schedule: Schedule.spaced('100 millis'),
    times: 30,
  }),
)
