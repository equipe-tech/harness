import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { Effect, FileSystem, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import { providerUsage } from './provider-usage.ts'

const later = Date.now() + 60 * 60 * 1000

type Observed = Partial<Parameters<QuotaLedger['Service']['observe']>[0]>

const withLedger = <A, E>(
  run: (
    observe: (
      provider: string,
      account: string,
      observed?: Observed,
    ) => Effect.Effect<void, unknown>,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const ledger = yield* Layer.build(QuotaLedger.sqlite(filename))
    const quota = yield* QuotaLedger.pipe(Effect.provide(Layer.succeedContext(ledger)))

    return yield* run((provider, account, observed) =>
      quota.observe({
        provider,
        account,
        window: 300,
        usedPercent: 100,
        resetsAt: later,
        observedAt: 1,
        ...observed,
      }),
    ).pipe(Effect.provide(SqliteClient.layer({ filename })))
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

test('lists every connected account with its unexpired quota windows', async () => {
  const usage = await withLedger((observe) =>
    Effect.all([
      observe('Codex', 'work', { window: 10_080, usedPercent: 61 }),
      observe('Codex', 'work', { usedPercent: 42 }),
      observe('Codex', 'work', { window: 1440, usedPercent: 99, resetsAt: 1 }),
      observe('Claude', ''),
    ]).pipe(
      Effect.andThen(
        providerUsage([
          { provider: 'Codex', id: 'work', label: 'work@example.com' },
          { provider: 'Codex', id: 'personal', label: 'me@example.com' },
        ]),
      ),
    ),
  )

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

test('lists only the connected Claude account when anonymous Claude usage exists', async () => {
  const usage = await withLedger((observe) =>
    observe('Claude', '').pipe(
      Effect.andThen(providerUsage([{ provider: 'Claude', id: 'studio', label: 'Studio' }])),
    ),
  )

  expect(usage).toEqual({
    accounts: [{ provider: 'Claude', id: 'studio', label: 'Studio', windows: [] }],
  })
})

test('keeps connected accounts and marks their quota unavailable when the ledger cannot be read', async () => {
  const usage = await withLedger((observe) =>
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
