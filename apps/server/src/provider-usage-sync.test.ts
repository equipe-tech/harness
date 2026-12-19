import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider, modelRouterLayer } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import type { ProviderProbe } from '@harness/contracts/provider-account'
import { Clock, Context, Deferred, Effect, Fiber, Layer, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import { stubLayer } from '../../../packages/provider-claude/src/provider-claude.fixture.ts'
import { ProviderAccounts } from './provider-accounts.ts'
import { makeUsageSync } from './provider-usage-sync.ts'
import { run, threadProject } from './scenario.test-utils.ts'

const account = { provider: 'Claude', id: 'work', label: 'Work' } as const

const usageAccounts = Effect.succeed({ accounts: [account], issues: [] })

const ready = (checkedAt: number, usedPercent: number): ProviderProbe => ({
  health: { status: 'Ready', plan: 'max', checkedAt },
  windows: [{ window: 'five_hour', usedPercent, resetsAt: 9_000_000, observedAt: checkedAt }],
})

test('probes a verified Claude account without repeating a failed discovery in the same refresh', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, fs } = yield* threadProject
      const root = join(directory, 'accounts')
      const added = join(root, 'added')
      let failedChecks = 0

      yield* fs.makeDirectory(added, { recursive: true })

      yield* fs.writeFileString(join(added, 'stub-email'), 'added@example.com')

      const platform = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
          ChildProcessSpawner.make((command) => {
            if (
              ChildProcess.isStandardCommand(command) &&
              command.args.includes('status') &&
              !command.options.env?.CLAUDE_CONFIG_DIR
            ) {
              failedChecks++
            }

            return spawner.spawn(command)
          }),
        ),
      ).pipe(Layer.provideMerge(BunServices.layer))

      const claude = stubLayer(
        {
          accountsDirectory: root,
          env: {
            CLAUDE_CONFIG_DIR: undefined,
            STUB_AUTH_STATUS: 'unavailable',
            STUB_PROBE: 'ready',
            STUB_LOG: join(directory, 'log'),
          },
        },
        platform,
      )

      const provider = Context.get(yield* Layer.build(modelRouterLayer([claude])), ModelProvider)
      const { usage } = yield* makeUsageSync(database, provider)
      const first = yield* usage()

      expect(first.issues).toEqual([
        { provider: 'Claude', status: 'Unavailable', version: '2.1.332' },
      ])

      expect(first.accounts[0]?.health?.status).toBe('Ready')
      expect(first.accounts[0]).not.toHaveProperty('probe')
      expect(failedChecks).toBe(1)

      yield* usage(true)

      expect(failedChecks).toBe(2)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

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

test('queues the third account until one of the two active probes finishes', () =>
  run(
    Effect.gen(function* () {
      const { database } = yield* threadProject
      const gate = yield* Deferred.make<void>()
      const pair = yield* Deferred.make<void>()
      const accounts = ['work', 'second', 'third'].map((id) => ({ ...account, id }))
      const started: Array<string> = []

      const { usage } = yield* makeUsageSync(database, {
        usageAccounts: Effect.succeed({ accounts, issues: [] }),
        probeUsage: ({ id }) =>
          Effect.gen(function* () {
            started.push(id)

            if (started.length === 2) {
              yield* Deferred.succeed(pair, undefined)
            }

            yield* Deferred.await(gate)

            return ready(0, 27)
          }),
      })

      const pending = yield* Effect.forkChild(usage())

      yield* Deferred.await(pair)

      yield* TestClock.adjust(0)

      expect(started).toHaveLength(2)

      yield* Deferred.succeed(gate, undefined)

      const result = yield* Fiber.join(pending)

      expect(result.accounts.map(({ id, windows }) => [id, windows?.[0]?.usedPercent])).toEqual([
        ['work', 27],
        ['second', 27],
        ['third', 27],
      ])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test.each([
  ['Unavailable', 'Unavailable'],
  ['Incompatible', 'Unavailable'],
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
