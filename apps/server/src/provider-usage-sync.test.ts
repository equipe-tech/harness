import { expect, test } from 'bun:test'

import { ProviderError } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import type { ProviderProbe } from '@harness/contracts/provider-account'
import { Clock, Context, Deferred, Effect, Fiber, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { ProviderAccounts } from './provider-accounts.ts'
import { makeUsageSync } from './provider-usage-sync.ts'
import { run, threadProject } from './scenario.test-utils.ts'

const account = { provider: 'Claude', id: 'work', label: 'Work' } as const

const usageAccounts = Effect.succeed({ accounts: [account], issues: [] })

const ready = (checkedAt: number, usedPercent: number): ProviderProbe => ({
  health: { status: 'Ready', plan: 'max', checkedAt },
  windows: [{ window: 'five_hour', usedPercent, resetsAt: 9_000_000, observedAt: checkedAt }],
})

test('checks every login independently once in five minutes and bypasses freshness on demand', () =>
  run(
    Effect.gen(function* () {
      const { database } = yield* threadProject
      const calls: Array<string> = []

      const { usage } = yield* makeUsageSync(database, {
        usageAccounts: Effect.sync(() => ({
          accounts: [{ ...account }, { ...account, id: 'other' }],
          issues: [{ provider: 'Codex', status: 'SignedOut' }] as const,
        })),
        probeUsage: ({ id }) =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            calls.push(id)

            return ready(now, id === 'work' ? 37 : 81)
          }),
      })

      const first = yield* usage()

      expect(first.issues).toEqual([{ provider: 'Codex', status: 'SignedOut' }])
      expect(first.accounts.map(({ windows }) => windows?.[0]?.usedPercent)).toEqual([37, 81])

      yield* TestClock.adjust(299_999)

      expect(yield* usage()).toEqual(first)
      expect(calls.toSorted()).toEqual(['other', 'work'])

      yield* TestClock.adjust(1)

      expect((yield* usage()).accounts[0]?.health?.lastSuccessAt).toBe(300_000)

      yield* TestClock.adjust(1000)

      expect((yield* usage(true)).accounts[1]?.health?.lastSuccessAt).toBe(301_000)
      expect(calls.toSorted()).toEqual(['other', 'other', 'other', 'work', 'work', 'work'])

      const bound = yield* usage(true, { provider: 'Claude', account: 'other' })

      expect(bound.accounts.map(({ id }) => id)).toEqual(['other'])
      expect(calls.slice(6)).toEqual(['other'])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('a slow shared check cannot roll back a newer observation received during a conversation', () =>
  run(
    Effect.gen(function* () {
      const { database } = yield* threadProject
      const started = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const ledger = Context.get(yield* Layer.build(QuotaLedger.sqlite(database)), QuotaLedger)
      let requests = 0

      const { usage } = yield* makeUsageSync(database, {
        usageAccounts,
        probeUsage: () =>
          Effect.gen(function* () {
            requests++

            yield* Deferred.succeed(started, undefined)

            yield* Deferred.await(finish)

            return ready(yield* Clock.currentTimeMillis, 17)
          }),
      })

      const pending = yield* Effect.all([usage(), usage(true)], { concurrency: 2 }).pipe(
        Effect.forkChild,
      )

      yield* Deferred.await(started)

      yield* TestClock.adjust(100)

      yield* ledger.observe({
        provider: 'Claude',
        account: 'work',
        window: 'five_hour',
        usedPercent: 63,
        observedAt: 100,
        resetsAt: 10_000,
      })

      yield* TestClock.adjust(100)

      yield* Deferred.succeed(finish, undefined)

      const responses = yield* Fiber.join(pending)

      expect(requests).toBe(1)

      expect(responses.map(({ accounts }) => accounts[0]?.windows?.[0]?.usedPercent)).toEqual([
        63, 63,
      ])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('failed checks retain valid quota and manual refresh respects server and progressive 429 delays', () =>
  run(
    Effect.gen(function* () {
      const { database } = yield* threadProject
      let calls = 0

      const { usage } = yield* makeUsageSync(database, {
        usageAccounts,
        probeUsage: () =>
          Effect.map(Clock.currentTimeMillis, (checkedAt): ProviderProbe => {
            calls++

            return calls === 1
              ? ready(checkedAt, 41)
              : {
                  health: { status: 'RateLimited', checkedAt, retryAt: 432_000 },
                  windows: [],
                }
          }),
      })

      yield* usage()

      yield* TestClock.adjust(5000)

      expect((yield* usage(true)).accounts[0]).toMatchObject({
        health: {
          status: 'RateLimited',
          checkedAt: 5000,
          lastSuccessAt: 0,
          retryAt: 432_000,
          plan: 'max',
        },
        windows: [{ usedPercent: 41, observedAt: 0 }],
      })

      yield* TestClock.setTime(431_999)

      yield* usage(true)

      expect(calls).toBe(2)

      yield* TestClock.setTime(432_000)

      expect((yield* usage()).accounts[0]?.health?.retryAt).toBe(1_032_000)
      expect(calls).toBe(3)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test.each([
  ['Unavailable', 'Unavailable'],
  ['SignedOut', 'NotFound'],
] as const)('classifies a missing resume account when the catalog reports %s', (status, reason) =>
  run(
    Effect.gen(function* () {
      const { database } = yield* threadProject

      const { usage } = yield* makeUsageSync(database, {
        usageAccounts: Effect.succeed({
          accounts: [],
          issues: [{ provider: 'Claude', status }],
        }),
      })

      const result = yield* Effect.flip(usage(true, { provider: 'Claude', account: 'gone' }))

      expect(result.reason).toBe(reason)
    }),
  ),
)

test('a complete catalog confirms removal even when another account or provider remains', () =>
  run(
    Effect.gen(function* () {
      const { database } = yield* threadProject

      const { usage } = yield* makeUsageSync(database, {
        usageAccounts: Effect.succeed({
          accounts: [account],
          issues: [{ provider: 'Codex', status: 'Unavailable' }],
        }),
      })

      const result = yield* Effect.flip(usage(true, { provider: 'Claude', account: 'gone' }))

      expect(result.reason).toBe('NotFound')
    }),
  ))

test('checks an account again after its sign-out fails partway', () =>
  run(
    Effect.gen(function* () {
      const { database } = yield* threadProject
      let signedIn = true

      const { usage, invalidate } = yield* makeUsageSync(database, {
        usageAccounts,
        probeUsage: () =>
          Effect.sync(() =>
            signedIn
              ? ready(0, 37)
              : { health: { status: 'SignedOut' as const, checkedAt: 0 }, windows: [] },
          ),
      })

      const controls = ProviderAccounts.fromControls(
        [
          {
            provider: 'Claude',
            signIn: () => Effect.succeed(account),
            setDefault: () => Effect.void,
            signOut: () =>
              Effect.suspend(() => {
                signedIn = false

                return Effect.fail(
                  new ProviderError({ reason: 'AccountCheckFailed', message: 'unverified' }),
                )
              }),
          },
        ],
        invalidate,
      )

      const accounts = yield* Effect.provide(ProviderAccounts, controls)

      expect((yield* usage()).accounts[0]?.health?.status).toBe('Ready')

      const failure = yield* Effect.flip(
        accounts.signOut({ provider: 'Claude', account: account.id }),
      )

      expect(failure.reason).toBe('Unavailable')
      expect((yield* usage()).accounts[0]?.health?.status).toBe('SignedOut')
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('keeps the rate-limit deadline after a failed sign-out and drops it after a successful one', () =>
  run(
    Effect.gen(function* () {
      const { database } = yield* threadProject
      let checks = 0
      let signOuts = 0

      const { usage, invalidate } = yield* makeUsageSync(database, {
        usageAccounts,
        probeUsage: () =>
          Effect.sync((): ProviderProbe => {
            checks++

            return {
              health: { status: 'RateLimited', checkedAt: 0, retryAt: 432_000 },
              windows: [],
            }
          }),
      })

      const controls = ProviderAccounts.fromControls(
        [
          {
            provider: 'Claude',
            signIn: () => Effect.succeed(account),
            setDefault: () => Effect.void,
            signOut: () =>
              Effect.suspend(() => {
                signOuts++

                return signOuts === 1
                  ? Effect.fail(new ProviderError({ reason: 'InvalidRequest', message: 'CLI' }))
                  : Effect.void
              }),
          },
        ],
        invalidate,
      )

      const accounts = yield* Effect.provide(ProviderAccounts, controls)
      const target = { provider: account.provider, account: account.id }

      yield* usage()

      yield* Effect.flip(accounts.signOut(target))

      expect((yield* usage(true)).accounts[0]?.health?.retryAt).toBe(432_000)
      expect(checks).toBe(1)

      yield* accounts.signOut(target)

      yield* usage(true)

      expect(checks).toBe(2)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('reconnecting the same account clears cached health and rejects a prior pending check', () =>
  run(
    Effect.gen(function* () {
      const { database } = yield* threadProject
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let checks = 0

      const { usage, invalidate } = yield* makeUsageSync(database, {
        usageAccounts,
        probeUsage: () =>
          Effect.gen(function* () {
            checks++

            if (checks === 1) {
              return { health: { status: 'SignedOut' as const, checkedAt: 0 }, windows: [] }
            }

            if (checks === 3) {
              yield* Deferred.succeed(entered, undefined)

              yield* Deferred.await(release)

              return ready(100, 93)
            }

            return ready(0, 21)
          }),
      })

      const controls = ProviderAccounts.fromControls(
        [
          {
            provider: 'Claude',
            signIn: () => Effect.succeed(account),
            setDefault: () => Effect.void,
            signOut: () => Effect.void,
          },
        ],
        invalidate,
      )

      const accounts = yield* Effect.provide(ProviderAccounts, controls)

      expect((yield* usage()).accounts[0]?.health?.status).toBe('SignedOut')

      yield* Stream.runDrain(accounts.add('Claude'))

      expect((yield* usage()).accounts[0]?.health?.status).toBe('Ready')

      yield* TestClock.adjust(100)

      const pending = yield* Effect.forkChild(usage(true).pipe(Effect.result))

      yield* Deferred.await(entered)

      yield* accounts.signOut({ provider: 'Claude', account: 'work' })

      yield* Deferred.succeed(release, undefined)

      expect(yield* Fiber.join(pending)).toMatchObject({
        _tag: 'Failure',
        failure: { reason: 'Unavailable' },
      })

      expect((yield* usage()).accounts[0]?.windows?.[0]?.usedPercent).toBe(21)
    }).pipe(Effect.provide(TestClock.layer())),
  ))
