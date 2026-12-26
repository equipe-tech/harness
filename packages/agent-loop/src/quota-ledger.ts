import { Quota, quotaAppliesToModel } from '@harness/contracts/provider-quota'
import { Cache, Clock, Context, Effect, Layer, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import type { Statement } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

import { WriterOperation } from './database-statements.ts'
import { threadDatabaseWriter } from './thread-database.ts'

type QuotaAccount = { readonly provider: string; readonly account?: string }

type MeterTarget = QuotaAccount & { readonly model?: string | undefined }

export type QuotaObservation = Quota & QuotaAccount

export class QuotaLedger extends Context.Service<
  QuotaLedger,
  {
    readonly observe: (observation: QuotaObservation) => Effect.Effect<void, SqlError>
    readonly limited: (
      provider: string,
      model: string,
    ) => Effect.Effect<ReadonlySet<string>, SqlError>
  }
>()('@harness/agent-loop/QuotaLedger') {
  static readonly sqlite = (filename: string) =>
    Layer.effect(QuotaLedger, makeLedger).pipe(Layer.provide(threadDatabaseWriter(filename)))

  static readonly discard = Layer.succeed(QuotaLedger, {
    observe: () => Effect.void,
    limited: () => Effect.succeed(new Set<string>()),
  })
}

export const quotaTableExists = (sql: SqlClient.SqlClient) =>
  sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'provider_quota'`.pipe(
    Effect.map((rows) => rows.length > 0),
  )

const makeLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const ready = quotaTableExists(sql).pipe(Effect.provideService(WriterOperation, 'QuotaRead'))

  if (!(yield* ready)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        if (yield* ready) {
          return
        }

        yield* sql`
          CREATE TABLE provider_quota (
            provider TEXT NOT NULL,
            account TEXT NOT NULL,
            window ANY NOT NULL,
            used_percent INTEGER NOT NULL CHECK (used_percent BETWEEN 0 AND 100),
            resets_at INTEGER NOT NULL,
            observed_at INTEGER NOT NULL,
            PRIMARY KEY (provider, account, window)
          ) STRICT, WITHOUT ROWID
        `
      }),
    )
  }

  return QuotaLedger.of({
    observe: (observation) => {
      const { provider, account = '', window, usedPercent, resetsAt, observedAt } = observation

      return sql`
        INSERT INTO provider_quota (provider, account, window, used_percent, resets_at, observed_at)
        VALUES (${provider}, ${account}, ${window}, ${usedPercent}, ${resetsAt}, ${observedAt})
        ON CONFLICT (provider, account, window) DO UPDATE SET
          used_percent = excluded.used_percent, resets_at = excluded.resets_at,
          observed_at = excluded.observed_at
        WHERE excluded.observed_at >= provider_quota.observed_at
      `.pipe(Effect.provideService(WriterOperation, 'QuotaUpdate'), Effect.asVoid)
    },
    limited: (provider, model) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          sql<{ readonly account: string; readonly window: Quota['window'] }>`
            SELECT account, window FROM provider_quota
            WHERE provider = ${provider} AND used_percent >= 100 AND resets_at > ${now}
          `.pipe(Effect.provideService(WriterOperation, 'QuotaRead')),
        ),
        Effect.map((rows) => {
          const limited = new Set<string>()

          for (const { account, window } of rows) {
            if (quotaAppliesToModel(window, model)) {
              limited.add(account)
            }
          }

          return limited
        }),
      ),
  })
})

const activeWindows = (sql: SqlClient.SqlClient, order: Statement.Fragment) => {
  const find = SqlSchema.findAll({
    Request: Schema.Struct({
      provider: Schema.NonEmptyString,
      account: Schema.String,
      now: Schema.Number,
    }),
    Result: Quota,
    execute: ({ provider, account, now }) => sql`
      SELECT used_percent AS usedPercent, window, resets_at AS resetsAt, observed_at AS observedAt
      FROM provider_quota
      WHERE provider = ${provider} AND account = ${account} AND resets_at > ${now}
      ORDER BY ${order}
    `,
  })

  return ({ provider, account = '' }: QuotaAccount) =>
    Clock.currentTimeMillis.pipe(Effect.flatMap((now) => find({ provider, account, now })))
}

export const readQuotaWindows = (sql: SqlClient.SqlClient) => activeWindows(sql, sql`window`)

const rankedWindows = (sql: SqlClient.SqlClient) =>
  activeWindows(sql, sql`used_percent DESC, observed_at DESC, window`)

const selectWindow = (read: ReturnType<typeof rankedWindows>) =>
  Effect.fnUntraced(function* ({ model, ...account }: MeterTarget) {
    const windows = yield* read(account)
    const now = yield* Clock.currentTimeMillis

    return windows.find(
      ({ window, resetsAt }) =>
        resetsAt > now && (model === undefined || quotaAppliesToModel(window, model)),
    )
  })

export const readQuota = (sql: SqlClient.SqlClient) => selectWindow(rankedWindows(sql))

export const readQuotaBatch = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  capacity: number,
) {
  const windows = yield* Cache.make({ capacity, lookup: rankedWindows(sql) })

  return selectWindow((account) => Cache.get(windows, account))
})
