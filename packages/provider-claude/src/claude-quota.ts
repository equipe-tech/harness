import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import { claudeModelFamily, roundQuotaPercent } from '@harness/contracts/provider-quota'
import type { Quota } from '@harness/contracts/provider-quota'
import { DateTime, Option, Schema } from 'effect'

import type { CliMessage } from './cli-protocol.ts'

const readWindows = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))

const readLiveWindow = Schema.decodeUnknownOption(
  Schema.Struct({
    utilization: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    resetsAt: Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: Math.floor(Number.MAX_SAFE_INTEGER / 1000) }),
    ),
  }),
)

const namedWindows = [
  'five_hour',
  'seven_day',
  'seven_day_opus',
  'seven_day_sonnet',
  'seven_day_fable',
  'seven_day_haiku',
  'seven_day_oauth_apps',
] as const

const isRateLimitType = Schema.is(
  Schema.Literals([...namedWindows, 'seven_day_overage_included', 'overage']),
)

export const quotaEvents = (
  message: Extract<CliMessage, { type: 'rate_limit_event' }>,
): ReadonlyArray<ProviderEvent> => {
  const info = Option.getOrUndefined(message.info)
  const windows = Option.getOrUndefined(readWindows(info?.unifiedWindows)) ?? {}
  const events = new Map<string, ProviderEvent>()

  const observe = (window: string, fields: unknown) => {
    const value = Option.getOrUndefined(readLiveWindow(fields))

    if (window && value) {
      events.set(window, {
        _tag: 'QuotaObserved',
        observation: {
          provider: 'Claude',
          window,
          usedPercent: roundQuotaPercent(value.utilization * 100),
          resetsAt: value.resetsAt * 1000,
          observedAt: message.observedAt,
        },
      })
    }
  }

  for (const [window, fields] of Object.entries(windows)) {
    observe(window, fields)
  }

  if (
    isRateLimitType(info?.rateLimitType) &&
    !events.has(info.rateLimitType) &&
    typeof info.utilization === 'number' &&
    info.utilization <= 1
  ) {
    observe(info.rateLimitType, info)
  }

  return [...events.values()]
}

const isoReset = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u),
).pipe(Schema.decodeTo(Schema.DateTimeUtcFromString))

const planPercent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }))

const readPlanWindow = Schema.decodeUnknownOption(
  Schema.Struct({ utilization: planPercent, resets_at: isoReset }),
)

const readPrecise = Schema.decodeUnknownOption(Schema.Struct({ utilization_precise: planPercent }))

const readModel = Schema.decodeUnknownOption(Schema.Struct({ display_name: Schema.String }))
const readScoped = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown))

export const planWindows = (limits: unknown, observedAt: number): ReadonlyArray<Quota> => {
  const fields = Option.getOrUndefined(readWindows(limits))

  if (!fields) {
    return []
  }

  const windows = new Map<string, Quota>()

  const observe = (window: string, row: unknown) => {
    const value = Option.getOrUndefined(readPlanWindow(row))

    if (!value || windows.has(window)) {
      return
    }

    const resetsAt = DateTime.toEpochMillis(value.resets_at)
    const precise = Option.getOrUndefined(readPrecise(row))?.utilization_precise

    if (resetsAt > 0) {
      windows.set(window, {
        window,
        usedPercent: roundQuotaPercent(precise ?? value.utilization),
        resetsAt,
        observedAt,
      })
    }
  }

  for (const name of namedWindows) {
    observe(name, fields[name])
  }

  for (const row of Option.getOrUndefined(readScoped(fields.model_scoped)) ?? []) {
    const model = Option.getOrUndefined(readModel(row))
    const family = model && claudeModelFamily(model.display_name)

    if (family) {
      observe(`seven_day_${family}`, row)
    }
  }

  return [...windows.values()]
}
