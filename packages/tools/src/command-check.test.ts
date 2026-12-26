import { expect, test } from 'bun:test'

import { Effect, Result, Semaphore } from 'effect'

import { runCheck } from './command-check.ts'

test('reports a check whose output cannot be collected as a tool failure', async () => {
  const result = await Effect.gen(function* () {
    return yield* runCheck(
      () =>
        Result.succeed({
          pid: 1,
          exited: Promise.reject(new Error('Command output could not be read.')),
          hasExited: () => true,
          resourceUsage: () => undefined,
          kill: () => undefined,
          write: () => undefined,
        }),
      () => undefined,
      yield* Semaphore.make(1),
    )
  }).pipe(Effect.result, Effect.runPromise)

  expect(Result.isFailure(result) && result.failure._tag).toBe('ToolFailure')
})
