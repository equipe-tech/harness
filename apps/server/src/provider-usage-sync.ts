import { SqliteClient } from '@effect/sql-sqlite-bun'
import type {
  ModelProvider,
  ProviderAccount,
  UsageAccount,
} from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import type {
  AccountHealth,
  AccountTarget,
  ProviderProbe,
  ProviderUsage,
} from '@harness/contracts/provider-account'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Cache, Clock, Context, Data, Effect, Layer, Option, Semaphore } from 'effect'

import { localProviderUsage } from './provider-usage.ts'
import { unavailable } from './workspace-unavailable.ts'

class Account extends Data.Class<AccountTarget> {}

class AccountProbe extends Context.Service<AccountProbe, Effect.Effect<ProviderProbe>>()(
  '@harness/server/AccountProbe',
) {}

const interval = 5 * 60_000

const nextAttempt = (health: AccountHealth, strikes: number) =>
  health.status === 'RateLimited'
    ? Math.max(health.retryAt ?? 0, health.checkedAt + interval * Math.min(12, 2 ** strikes))
    : undefined

const checkResult = (
  health: AccountHealth,
  previous: AccountHealth | undefined,
  strikes: number,
): AccountHealth => {
  if (health.status === 'Ready') {
    return { ...health, lastSuccessAt: health.checkedAt }
  }

  const { lastSuccessAt, plan, version } = previous ?? {}
  const retryAt = nextAttempt(health, strikes)

  return {
    ...(plan && { plan }),
    ...(version && { version }),
    ...health,
    ...(lastSuccessAt !== undefined && { lastSuccessAt }),
    ...(retryAt !== undefined && { retryAt }),
  }
}

const record = Effect.fnUntraced(function* (
  ledger: QuotaLedger['Service'] | undefined,
  account: ProviderAccount,
  report: ProviderProbe,
  started: number,
) {
  if (report.health.status !== 'Ready') {
    yield* Effect.annotateCurrentSpan('ledger', 'Skipped')

    return report.health
  }

  const windows = report.windows.filter(({ resetsAt }) => resetsAt > report.health.checkedAt)

  if (ledger && windows.length > 0) {
    const saved = yield* Effect.forEach(windows, (window) =>
      ledger.observe({
        ...window,
        provider: account.provider,
        account: account.id,
        observedAt: Math.min(started, window.observedAt),
      }),
    ).pipe(Effect.result)

    yield* Effect.annotateCurrentSpan('ledger', saved._tag === 'Success' ? 'Completed' : 'Failed')

    if (saved._tag === 'Success') {
      return report.health
    }
  } else {
    yield* Effect.annotateCurrentSpan('ledger', ledger ? 'NoWindows' : 'Missing')
  }

  return { ...report.health, status: 'Unavailable' as const }
})

const accountChecks = Effect.fnUntraced(function* (ledger: QuotaLedger['Service'] | undefined) {
  const permits = yield* Semaphore.make(2)

  return yield* Cache.make({
    capacity: 128,
    timeToLive: '24 hours',
    lookup: ({ provider, account: id }: Account) =>
      Effect.gen(function* () {
        let latest: AccountHealth | undefined
        let strikes = 0
        let revoked = false

        const check = Effect.fnUntraced(
          function* (label: string) {
            if (revoked) {
              return yield* unavailable()
            }

            const account = { provider, id, label }
            const started = yield* Clock.currentTimeMillis
            const probe = yield* AccountProbe
            const report = yield* probe

            if (revoked) {
              return yield* unavailable()
            }

            const health = yield* record(ledger, account, report, started)

            yield* Effect.annotateCurrentSpan('status', health.status)

            latest = checkResult(health, latest, strikes)

            strikes = health.status === 'RateLimited' ? Math.min(4, strikes + 1) : 0

            return latest
          },
          Effect.withSpan('ProviderUsage.check', { attributes: { provider } }),
        )

        const pending = yield* Cache.make({
          capacity: 1,
          timeToLive: 0,
          requireServicesAt: 'lookup',
          lookup: (label: string) => permits.withPermit(check(label)),
        })

        const read = (label: string, force: boolean, probe: Effect.Effect<ProviderProbe>) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) => {
            if (
              latest &&
              ((latest.retryAt ?? 0) > now || (!force && now - latest.checkedAt < interval))
            ) {
              return Effect.succeed(latest)
            }

            return Cache.get(pending, label).pipe(Effect.provideService(AccountProbe, probe))
          })

        return {
          read,
          limitedAt: (now: number) => (latest?.retryAt ?? 0) > now,
          revoke: () => {
            revoked = true
          },
        }
      }),
  })
})

export const makeUsageSync = Effect.fnUntraced(function* (
  filename: string,
  provider: Pick<ModelProvider['Service'], 'probeUsage' | 'usageAccounts'>,
) {
  const sqlite = SqliteClient.layer({ filename, readonly: true, busyTimeout: '250 millis' })

  const ledger = yield* Layer.build(QuotaLedger.sqlite(filename)).pipe(
    Effect.map(Context.get(QuotaLedger)),
    Effect.orElseSucceed(() => undefined),
  )

  const checks = yield* accountChecks(ledger)

  const invalidate = Effect.fnUntraced(function* (
    { provider, account }: AccountTarget,
    keepRetryDeadline: boolean = false,
  ) {
    const key = new Account({ provider, account })
    const entry = yield* Cache.getOption(checks, key)
    const now = yield* Clock.currentTimeMillis

    if (Option.isSome(entry) && !(keepRetryDeadline && entry.value.limitedAt(now))) {
      entry.value.revoke()

      yield* Cache.invalidate(checks, key)
    }
  })

  const usage = Effect.fnUntraced(function* (force: boolean = false, target?: AccountTarget) {
    const { accounts, issues } = yield* (
      provider.usageAccounts ?? Effect.succeed({ accounts: [], issues: [] })
    )

    const selected = target
      ? accounts.filter(({ provider, id }) => provider === target.provider && id === target.account)
      : accounts

    if (target && selected.length === 0) {
      const incomplete =
        !provider.usageAccounts ||
        issues.some((issue) => issue.provider === target.provider && issue.status !== 'SignedOut')

      return yield* new WorkspaceError({ reason: incomplete ? 'Unavailable' : 'NotFound' })
    }

    const listed = yield* Effect.forEach(
      selected,
      ({ probe, ...account }: UsageAccount) => {
        const check = probe ?? provider.probeUsage?.(account)

        if (!check) {
          return Effect.succeed(account)
        }

        return Cache.get(
          checks,
          new Account({ provider: account.provider, account: account.id }),
        ).pipe(
          Effect.flatMap(({ read }) => read(account.label, force, check)),
          Effect.map((health) => ({ ...account, health })),
        )
      },
      { concurrency: 'unbounded' },
    )

    const result = yield* localProviderUsage(filename, sqlite, Effect.succeed(listed))

    return { ...result, ...(issues.length > 0 && { issues }) } satisfies ProviderUsage
  })

  return { usage, invalidate }
})
