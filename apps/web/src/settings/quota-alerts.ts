import { ProviderName } from '@harness/contracts/provider-account'
import type { ProviderUsage } from '@harness/contracts/provider-account'
import { Quota } from '@harness/contracts/provider-quota'
import { Clock, Context, Effect, Layer, Schema, Stream, SubscriptionRef } from 'effect'
import { Digest } from 'effect/crypto'
import { AsyncResult } from 'effect/reactivity'
import { Command, Query } from 'effect/ui'
import { Toaster } from 'effect/ui/kit'

import { GetProviderUsage } from '../queries/GetProviderUsage.ts'
import { knownQuotaWindow } from './quota-window.ts'
import { systemNotifier } from './system-notifications.ts'
import type { NotificationAccess } from './system-notifications.ts'
import { defaultUsage, usageCards } from './usage-preferences.ts'

const noticeFields = { body: Schema.String, tag: Schema.String }

export const QuotaNotice = Schema.Struct({
  ...noticeFields,
  exhausted: Schema.optionalKey(
    Schema.Struct({
      provider: ProviderName,
      account: Schema.NonEmptyString,
      window: Quota.fields.window,
      resetsAt: Quota.fields.resetsAt,
    }),
  ),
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

  for (const { heading, windows, provider, account, number } of cards) {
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
          ...(quota.usedPercent === 100 &&
            !number &&
            account.id !== '' && {
              exhausted: {
                provider,
                account: account.id,
                window: quota.window,
                resetsAt: quota.resetsAt,
              },
            }),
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

type Polling = 'Off' | 'Foreground' | 'Background'

const makePolling = Effect.gen(function* () {
  const mode = yield* SubscriptionRef.make<Polling>('Off')

  return {
    changes: SubscriptionRef.changes(mode),
    set: (next: Polling) => SubscriptionRef.set(mode, next),
  }
})

export class QuotaPolling extends Context.Service<
  QuotaPolling,
  Effect.Success<typeof makePolling>
>()('settings/QuotaPolling') {
  static readonly layer = Layer.effect(this, makePolling)
}

export const watchQuotaAccess = (inApp: boolean, system?: Stream.Stream<NotificationAccess>) => {
  const fallback: Polling = inApp ? 'Foreground' : 'Off'

  const modes = system
    ? Stream.map(system, (permission): Polling =>
        permission === 'Granted' ? 'Background' : fallback,
      )
    : Stream.succeed(fallback)

  return modes.pipe(
    Stream.tap((mode) => QuotaPolling.use((polling) => polling.set(mode))),
    Stream.drain,
  )
}

const changes = Stream.unwrap(Effect.map(QuotaPolling, (polling) => polling.changes)).pipe(
  Stream.changes,
)

export const quotaNotices = changes.pipe(
  Stream.map((mode) => mode !== 'Off'),
  Stream.changes,
  Stream.switchMap((enabled) => (enabled ? GetProviderUsage.changes({}) : Stream.empty)),
  Stream.filter(AsyncResult.isSuccess),
  Stream.filter((usage) => !usage.waiting),
  Stream.mapAccumEffect(
    (): Observations | null => null,
    (previous, usage) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => quotaAlerts(previous, usage.value, now)),
  ),
  Stream.provide(Digest.layerWebCrypto),
  Stream.drainFork(
    changes.pipe(
      Stream.switchMap((mode) => (mode === 'Background' ? backgroundChecks : Stream.empty)),
    ),
  ),
)

export class AnnounceQuota extends Command.Service<AnnounceQuota>()('settings/AnnounceQuota', {
  args: { ...noticeFields, channel: Schema.Literals(['Toast', 'System']) },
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
