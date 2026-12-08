import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { Effect, FileSystem, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import { providerUsage } from './provider-usage.ts'

const later = Date.now() + 60 * 60 * 1000

test('lists every connected account with its unexpired quota windows', async () => {
  const usage = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const ledger = yield* Layer.build(QuotaLedger.sqlite(filename))
    const { observe } = yield* QuotaLedger.pipe(Effect.provide(Layer.succeedContext(ledger)))

    const window = (provider: string, account: string, minutes: number, used: number) =>
      observe({
        provider,
        account,
        window: minutes,
        usedPercent: used,
        resetsAt: minutes === 1440 ? 1 : later,
        observedAt: 1,
      })

    yield* Effect.all([
      window('Codex', 'work', 10_080, 61),
      window('Codex', 'work', 300, 42),
      window('Codex', 'work', 1440, 99),
      window('Claude', '', 300, 100),
    ])

    return yield* providerUsage([
      { provider: 'Codex', id: 'work', label: 'work@example.com' },
      { provider: 'Codex', id: 'personal', label: 'me@example.com' },
    ]).pipe(Effect.provide(SqliteClient.layer({ filename })))
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(usage).toEqual({
    accounts: [
      {
        provider: 'Codex',
        id: 'work',
        label: 'work@example.com',
        windows: [
          { window: 300, usedPercent: 42, resetsAt: later, observedAt: 1 },
          { window: 10_080, usedPercent: 61, resetsAt: later, observedAt: 1 },
        ],
      },
      { provider: 'Codex', id: 'personal', label: 'me@example.com', windows: [] },
      {
        provider: 'Claude',
        id: '',
        label: 'Claude',
        windows: [{ window: 300, usedPercent: 100, resetsAt: later, observedAt: 1 }],
      },
    ],
  })
})

const withLedger = <A, E>(
  run: (
    filename: string,
    observe: (provider: string, account: string) => Effect.Effect<void, unknown>,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const ledger = yield* Layer.build(QuotaLedger.sqlite(filename))
    const quota = yield* QuotaLedger.pipe(Effect.provide(Layer.succeedContext(ledger)))

    return yield* run(filename, (provider, account) =>
      quota.observe({
        provider,
        account,
        window: 300,
        usedPercent: 100,
        resetsAt: later,
        observedAt: 1,
      }),
    ).pipe(Effect.provide(SqliteClient.layer({ filename })))
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

test('lists only the connected Claude account when anonymous Claude usage exists', async () => {
  const usage = await withLedger((_filename, observe) =>
    observe('Claude', '').pipe(
      Effect.andThen(providerUsage([{ provider: 'Claude', id: 'studio', label: 'Studio' }])),
    ),
  )

  expect(usage).toEqual({
    accounts: [{ provider: 'Claude', id: 'studio', label: 'Studio', windows: [] }],
  })
})

test('keeps connected accounts and marks their quota unavailable when the ledger cannot be read', async () => {
  const usage = await withLedger((_filename, observe) =>
    Effect.gen(function* () {
      yield* observe('Codex', 'work')

      const sql = yield* SqlClient.SqlClient

      yield* sql`DROP TABLE provider_quota`

      yield* sql`CREATE TABLE provider_quota (provider TEXT)`

      return yield* providerUsage([{ provider: 'Codex', id: 'work', label: 'work@example.com' }])
    }),
  )

  expect(usage).toEqual({
    accounts: [{ provider: 'Codex', id: 'work', label: 'work@example.com', windows: null }],
  })
})
