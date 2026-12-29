import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { foregroundQuit } from './foreground-quit.ts'

test.each([
  ['SIGINT', process.pid, 'Enabled', true],
  ['SIGTERM', process.pid, 'Enabled', false],
  ['SIGTERM', 0, 'Unknown', false],
  ['SIGTERM', 0, 'Disabled', true],
] as const)(
  '%s with the service at pid %d and startup %s quits: %p',
  (signal, pid, startup, quits) =>
    Effect.gen(function* () {
      const quit = yield* foregroundQuit(Effect.succeed({ pid, startup }))

      yield* Effect.yieldNow

      expect(quit()).toBe(false)

      process.emit(signal, signal)

      expect(quit()).toBe(quits)
    }).pipe(Effect.scoped, Effect.runPromise),
)
