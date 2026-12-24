import { expect, test } from 'bun:test'

import { Effect, Logger } from 'effect'

import { maintenanceJob } from './lifecycle-maintenance.ts'

test('reports a failing job once until it succeeds again and stays quiet for a healthy job', async () => {
  const logs: Array<unknown> = []
  const logger = Logger.make(({ message }) => logs.push(message))
  const deadlines = maintenanceJob('Deadlines')
  const completion = maintenanceJob('Completion')
  const failed = deadlines(Effect.fail('locked')).pipe(Effect.ignore)

  await Effect.gen(function* () {
    yield* completion(Effect.succeed([]))

    yield* failed

    yield* failed

    yield* deadlines(Effect.void)

    yield* failed
  }).pipe(Effect.provide(Logger.layer([logger])), Effect.runPromise)

  expect(logs).toEqual([
    ['Lifecycle maintenance failed.', { job: 'Deadlines' }],
    ['Lifecycle maintenance failed.', { job: 'Deadlines' }],
  ])
})
