import { Quota } from '@harness/contracts/provider-quota'
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

import { threadDatabaseWriter } from './thread-database.ts'

type QuotaAccount = { readonly provider: string; readonly account?: string }

export type QuotaObservation = Quota & QuotaAccount

export class QuotaLedger extends Context.Service<
  QuotaLedger,
  {
    readonly observe: (observation: QuotaObservation) => Effect.Effect<void, SqlError>
    readonly limited: (provider: string) => Effect.Effect<ReadonlySet<string>, SqlError>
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
  const ready = quotaTableExists(sql)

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
      `.pipe(Effect.asVoid)
    },
    limited: (provider) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap(
          (now) => sql<{ readonly account: string }>`
            SELECT DISTINCT account FROM provider_quota
            WHERE provider = ${provider} AND used_percent >= 100 AND resets_at > ${now}
          `,
        ),
        Effect.map((rows) => new Set(rows.map(({ account }) => account))),
      ),
  })
})

export const readQuota = (sql: SqlClient.SqlClient) => {
  const find = SqlSchema.findOneOption({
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
      ORDER BY used_percent DESC, observed_at DESC, window LIMIT 1
    `,
  })

  return ({ provider, account = '' }: QuotaAccount) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => find({ provider, account, now })),
      Effect.map(Option.getOrUndefined),
    )
}

export const readQuotaWindows = (sql: SqlClient.SqlClient) => {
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
      ORDER BY window
    `,
  })

  return ({ provider, account = '' }: QuotaAccount) =>
    Clock.currentTimeMillis.pipe(Effect.flatMap((now) => find({ provider, account, now })))
}
