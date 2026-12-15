import { ProviderName } from '@harness/contracts/provider-account'
import type { ProviderUsage } from '@harness/contracts/provider-account'
import type { Quota } from '@harness/contracts/provider-quota'
import { Clock, Effect, Schema, Stream } from 'effect'
import { Digest } from 'effect/crypto'
import { AsyncResult } from 'effect/reactivity'
import { Command, Query } from 'effect/ui'
import { Toaster } from 'effect/ui/kit'

import { GetProviderUsage } from '../queries/GetProviderUsage.ts'
import { knownQuotaWindow } from './quota-window.ts'
import { accessChanges, systemNotifier } from './system-notifications.ts'
import { defaultUsage, usageCards } from './usage-preferences.ts'

export const QuotaNotice = Schema.Struct({
  body: Schema.String,
  tag: Schema.String,
  exhausted: Schema.optionalKey(ProviderName),
})

type Observation = { readonly observedAt: number; readonly warnedUntil: number | null }

type Observations = ReadonlyMap<string, Observation>

const newlyObserved = (last: Observation | undefined, at: number, now: number) =>
  at <= now && (last === undefined || at > last.observedAt)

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
  const alerts: Array<typeof QuotaNotice.Type> = []

  for (const { heading, windows, provider, number } of cards) {
    for (const [index, { id, name, quota }] of windows.entries()) {
      const last = observations.get(id)

      if (!newlyObserved(last, quota.observedAt, now)) {
        continue
      }

      const { reading, status } = transition(last, quota)

      observations.set(id, reading)

      if (previous !== null && status) {
        const period = knownQuotaWindow(quota.window) ? name : `Window #${index + 1}`

        const tag = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(id))

        alerts.push({
          ...(quota.usedPercent === 100 && !number && { exhausted: provider }),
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
  Stream.filter(AsyncResult.isSuccess),
  Stream.filter((usage) => !usage.waiting),
  Stream.mapAccumEffect(
    (): Observations | null => null,
    (previous, usage) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => quotaAlerts(previous, usage.value, now)),
  ),
  Stream.provide(Digest.layerWebCrypto),
)

export const quotaNotices = (inApp: boolean, system: boolean) => {
  if (!system) {
    return changes
  }

  return accessChanges.pipe(
    Stream.switchMap((access) =>
      access === 'Granted'
        ? changes.pipe(Stream.drainFork(backgroundChecks))
        : inApp
          ? changes
          : Stream.empty,
    ),
  )
}

export class AnnounceQuota extends Command.Service<AnnounceQuota>()('settings/AnnounceQuota', {
  args: { ...QuotaNotice.fields, channel: Schema.Literals(['Toast', 'System']) },
  success: Schema.Boolean,
  mode: 'switch',
  group: ['tag'],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.all([Toaster, systemNotifier]),
      ([toaster, system]) =>
        ({ channel, body, tag }) =>
          channel === 'Toast'
            ? toaster.add({ id: tag, title: body, type: 'info' }).pipe(Effect.as(false))
            : system.show({ body, tag }, null),
    ),
  )
}

export class CloseQuota extends Command.Service<CloseQuota>()('settings/CloseQuota', {
  args: { key: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Toaster,
      (toaster) =>
        ({ key }) =>
          toaster.close(key),
    ),
  )
}
