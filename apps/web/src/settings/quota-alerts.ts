import type { ProviderUsage } from '@harness/contracts/provider-account'
import type { Quota } from '@harness/contracts/provider-quota'
import { Clock, Effect, Stream } from 'effect'
import { Digest } from 'effect/crypto'
import { AsyncResult } from 'effect/reactivity'
import { Query } from 'effect/ui'

import { GetProviderUsage } from '../queries/GetProviderUsage.ts'
import { knownQuotaWindow } from './quota-window.ts'
import { accessChanges, showNotification } from './system-notifications.ts'
import { defaultUsage, usageCards } from './usage-preferences.ts'

type Observation = { readonly observedAt: number; readonly warnedUntil: number | null }

type Observations = ReadonlyMap<string, Observation>

const transition = (previous: Observation | undefined, quota: Quota) => {
  const { observedAt, usedPercent, resetsAt } = quota
  const warnedUntil = previous?.warnedUntil ?? null
  const high = usedPercent >= 90

  if (warnedUntil !== null && observedAt < warnedUntil) {
    return { reading: { observedAt, warnedUntil: high ? resetsAt : warnedUntil } }
  }

  return {
    reading: { observedAt, warnedUntil: high ? resetsAt : null },
    status: high ? `${usedPercent}% used` : warnedUntil !== null ? 'Quota restored' : undefined,
  }
}

export const quotaAlerts = Effect.fnUntraced(function* (
  previous: Observations | null,
  usage: ProviderUsage,
  now: number,
) {
  const digest = yield* Digest.Digest

  const observations = new Map(previous)
  const { cards } = usageCards(usage.accounts, defaultUsage, now)
  const alerts: Array<{ body: string; tag: string }> = []

  for (const { heading, windows } of cards) {
    for (const [index, { id, name, quota }] of windows.entries()) {
      const last = observations.get(id)

      if (quota.observedAt > now || (last && quota.observedAt <= last.observedAt)) {
        continue
      }

      const { reading, status } = transition(last, quota)

      observations.set(id, reading)

      if (previous !== null && status) {
        const period = knownQuotaWindow(quota.window) ? name : `Window #${index + 1}`

        const tag = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(id))

        alerts.push({
          body: `${heading} · ${period} · ${status}`,
          tag: `quota:${tag}`,
        })
      }
    }
  }

  return [observations, alerts] as const
})

const backgroundChecks = Stream.unwrap(
  Effect.gen(function* () {
    const visibility = yield* Query.Visibility
    const connectivity = yield* Query.Connectivity

    return Stream.tick('5 minutes').pipe(
      Stream.drop(1),
      Stream.filter(() => !visibility.get() && connectivity.get()),
      Stream.tap(() => GetProviderUsage.invalidate()),
    )
  }),
)

const changes = GetProviderUsage.changes({}).pipe(
  Stream.drainFork(backgroundChecks),
  Stream.filter(AsyncResult.isSuccess),
  Stream.filter((usage) => !usage.waiting),
  Stream.mapAccumEffect(
    (): Observations | null => null,
    (previous, usage) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => quotaAlerts(previous, usage.value, now)),
  ),
  Stream.provide(Digest.layerWebCrypto),
  Stream.mapEffect(showNotification, { concurrency: 'unbounded', unordered: true }),
  Stream.filter(Boolean),
)

export const quotaNotificationClicks = accessChanges.pipe(
  Stream.switchMap((access) => (access === 'Granted' ? changes : Stream.empty)),
)
