import { expect, test } from 'bun:test'

import type { ProviderUsage } from '@harness/contracts/provider-account'
import { Deferred, Effect, Queue, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { TestClock } from 'effect/testing'
import { Query } from 'effect/ui'

import { quotaAlertSubscription, quotaObservationSubscription } from '../app-settings.ts'
import { GetProviderUsage } from '../queries/GetProviderUsage.ts'
import { defaultPreferences } from './preferences.ts'
import { QuotaPolling, watchQuotaAccess } from './quota-alerts.ts'

const usage = (usedPercent: number, observedAt: number, resetsAt: number): ProviderUsage => ({
  accounts: [
    {
      provider: 'Codex',
      id: 'private-id',
      label: 'Work',
      windows: [{ window: 300, usedPercent, observedAt, resetsAt }],
    },
  ],
})

const granted = Stream.succeed('Granted' as const)
const denied = Stream.succeed('Denied' as const)

const observeUsage = Effect.fnUntraced(function* (response: () => ProviderUsage) {
  const reads = yield* Queue.unbounded<void>()
  const notice = yield* Deferred.make<string>()

  const query = GetProviderUsage.toLayer(() =>
    Queue.offer(reads, undefined).pipe(Effect.map(response)),
  )

  yield* quotaObservationSubscription.stream.pipe(
    Stream.runForEach(({ tag }) => Deferred.succeed(notice, tag)),
    Effect.provide(query),
    Effect.forkScoped({ startImmediately: true }),
  )

  return { reads, notice }
})

test('restores an expired quota across channel changes and a permission gap', async () => {
  await Effect.gen(function* () {
    let response = usage(100, 0, 1000)

    const { reads, notice } = yield* observeUsage(() => response)

    yield* Stream.runDrain(watchQuotaAccess(false, granted))

    yield* Queue.take(reads)

    yield* TestClock.adjust('6 seconds')

    yield* Stream.runDrain(watchQuotaAccess(true, granted))

    yield* Stream.runDrain(watchQuotaAccess(true, denied))

    yield* TestClock.adjust('1 second')

    expect(yield* Queue.clear(reads)).toHaveLength(0)

    yield* Stream.runDrain(watchQuotaAccess(false, denied))

    yield* TestClock.adjust('1 minute')

    expect(yield* Queue.clear(reads)).toHaveLength(0)

    response = usage(2, 67_000, 120_000)

    yield* Stream.runDrain(watchQuotaAccess(false, granted))

    expect(yield* Deferred.await(notice)).toBe(
      'quota:70538e72ab1c0113301b44de3a470b0ece75407995b56d047596c509fe2e2ee2',
    )
  }).pipe(
    Effect.scoped,
    Effect.provide([QuotaPolling.layer, Query.layer()]),
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('only polls hidden usage with permission and connectivity, without restarting on a toast toggle', async () => {
  const connectivity = Query.makeSignal(true)

  const hidden = quotaAlertSubscription(AsyncResult.success({ preview: false, threads: [] }), {
    preferences: { ...defaultPreferences, inAppNotifications: true },
    visible: false,
  })

  await Effect.gen(function* () {
    const { reads } = yield* observeUsage(() => ({ accounts: [] }))

    yield* Stream.runDrain(watchQuotaAccess(false, denied))

    yield* Stream.runDrain(hidden.stream)

    yield* TestClock.adjust('5 minutes')

    expect(yield* Queue.clear(reads)).toHaveLength(0)

    yield* Stream.runDrain(watchQuotaAccess(false, granted))

    yield* Queue.take(reads)

    yield* TestClock.adjust('4 minutes')

    expect(yield* Queue.clear(reads)).toHaveLength(0)

    yield* Stream.runDrain(watchQuotaAccess(true, granted))

    yield* TestClock.adjust('1 minute')

    expect(yield* Queue.clear(reads)).toHaveLength(1)

    connectivity.set(false)

    yield* TestClock.adjust('5 minutes')

    connectivity.set(true)

    yield* Stream.runDrain(watchQuotaAccess(false, denied))

    yield* TestClock.adjust('5 minutes')

    expect(yield* Queue.clear(reads)).toHaveLength(0)
  }).pipe(
    Effect.scoped,
    Effect.provide([QuotaPolling.layer, Query.layer()]),
    Effect.provideService(Query.Visibility, Query.makeSignal(false)),
    Effect.provideService(Query.Connectivity, connectivity),
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})
