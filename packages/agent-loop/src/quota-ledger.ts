import { SqliteClient } from '@effect/sql-sqlite-bun'
import { Quota } from '@harness/contracts/provider-quota'
import { Clock, Context, Duration, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

export type QuotaAccount =
  | { readonly provider: 'Codex'; readonly account: string }
  | { readonly provider: 'Claude' }

export type QuotaObservation = Omit<Quota, 'window'> & {
  readonly observedAt: number
} & (
    | (Extract<QuotaAccount, { provider: 'Codex' }> & { readonly window: number })
    | (Extract<QuotaAccount, { provider: 'Claude' }> & { readonly window: string })
  )

export class QuotaLedger extends Context.Service<
  QuotaLedger,
  {
    readonly observe: (observation: QuotaObservation) => Effect.Effect<void, SqlError>
  }
>()('@harness/agent-loop/QuotaLedger') {
  static readonly sqlite = (filename: string) =>
    Layer.effect(QuotaLedger, makeLedger).pipe(Layer.provide(SqliteClient.layer({ filename })))

  static readonly discard = Layer.succeed(QuotaLedger, { observe: () => Effect.void })
}

const retentionMs = Duration.toMillis(Duration.minutes(15))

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
      const { provider, window, usedPercent, resetsAt, observedAt } = observation
      const account = provider === 'Codex' ? observation.account : ''

      return sql`
        INSERT INTO provider_quota (provider, account, window, used_percent, resets_at, observed_at)
        VALUES (${provider}, ${account}, ${window}, ${usedPercent}, ${resetsAt}, ${observedAt})
        ON CONFLICT (provider, account, window) DO UPDATE SET
          used_percent = excluded.used_percent, resets_at = excluded.resets_at,
          observed_at = excluded.observed_at
        WHERE excluded.observed_at >= provider_quota.observed_at
      `.pipe(Effect.asVoid)
    },
  })
})

export const readQuota = (sql: SqlClient.SqlClient) => {
  const find = SqlSchema.findOneOption({
    Request: Schema.Struct({
      provider: Schema.Literals(['Claude', 'Codex']),
      account: Schema.String,
      now: Schema.Number,
    }),
    Result: Quota,
    execute: ({ provider, account, now }) => sql`
      SELECT used_percent AS usedPercent, window, resets_at AS resetsAt FROM provider_quota
      WHERE provider = ${provider} AND account = ${account}
        AND resets_at > ${now} AND observed_at > ${now - retentionMs}
      ORDER BY used_percent DESC, observed_at DESC, window LIMIT 1
    `,
  })

  return (key: QuotaAccount) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        find({ ...key, now, account: key.provider === 'Codex' ? key.account : '' }),
      ),
      Effect.map(Option.getOrUndefined),
    )
}
