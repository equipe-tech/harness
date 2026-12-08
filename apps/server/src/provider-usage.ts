import type { ProviderAccount } from '@harness/agent-loop/model-provider'
import { quotaTableExists, readQuotaWindows } from '@harness/agent-loop/quota-ledger'
import type { AccountUsage, ProviderUsage } from '@harness/contracts/provider-account'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import type { Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

const unlisted = (provider: AccountUsage['provider']): ProviderAccount => ({
  provider,
  id: '',
  label: provider,
})

export const providerUsage = Effect.fnUntraced(function* (
  accounts: ReadonlyArray<ProviderAccount>,
) {
  const sql = yield* SqlClient.SqlClient

  if (!(yield* quotaTableExists(sql))) {
    return withoutWindows(accounts)
  }

  const readWindows = readQuotaWindows(sql)

  const listed = accounts.some(({ provider }) => provider === 'Claude')
    ? accounts
    : [...accounts, unlisted('Claude')]

  const usage = yield* Effect.forEach(listed, (account) =>
    readWindows({ provider: account.provider, account: account.id }).pipe(
      Effect.map((windows): AccountUsage => ({ ...account, windows })),
      Effect.orElseSucceed((): AccountUsage => ({ ...account, windows: null })),
    ),
  )

  return {
    accounts: usage.filter(({ id, windows }) => id !== '' || (windows?.length ?? 0) > 0),
  } satisfies ProviderUsage
})

const withoutWindows = (accounts: ReadonlyArray<ProviderAccount>): ProviderUsage => ({
  accounts: accounts.map((account) => ({ ...account, windows: [] })),
})

const unreadWindows = (accounts: ReadonlyArray<ProviderAccount>): ProviderUsage => ({
  accounts: accounts.map((account) => ({ ...account, windows: null })),
})

export const localProviderUsage = (
  filename: string,
  sqlite: Layer.Layer<SqlClient.SqlClient, SqlError>,
  listAccounts: Effect.Effect<ReadonlyArray<ProviderAccount>>,
): Effect.Effect<ProviderUsage, WorkspaceError> =>
  Effect.gen(function* () {
    const accounts = yield* listAccounts
    const exists = yield* Effect.promise(() => Bun.file(filename).exists())

    return exists
      ? yield* providerUsage(accounts).pipe(
          Effect.provide(sqlite),
          Effect.orElseSucceed(() => unreadWindows(accounts)),
        )
      : withoutWindows(accounts)
  }).pipe(Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })))
