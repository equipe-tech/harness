import { requestPairing, requestPairingAt } from '@harness/server/local-connection'
import { Effect, Schedule } from 'effect'

export const attach = <E, R>(startup: Effect.Effect<string, E, R>) =>
  requestPairing.pipe(
    Effect.retry({
      while: (error) => error._tag === 'ServerNotRunning',
      schedule: Schedule.spaced('100 millis'),
      times: 30,
    }),
    Effect.catchTag('ServerNotRunning', () => Effect.flatMap(startup, requestPairingAt)),
  )
