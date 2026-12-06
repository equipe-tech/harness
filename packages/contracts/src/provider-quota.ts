import { Schema } from 'effect'

export const MeterPercent = Schema.Natural.check(Schema.isLessThanOrEqualTo(100))

export const roundQuotaPercent = (percent: number): number =>
  percent <= 0 ? 0 : percent >= 100 ? 100 : Math.max(1, Math.min(99, Math.round(percent)))

export const Quota = Schema.Struct({
  usedPercent: MeterPercent,
  window: Schema.Union([Schema.Natural.check(Schema.isGreaterThan(0)), Schema.NonEmptyString]),
  resetsAt: Schema.Natural,
  observedAt: Schema.Natural,
})

export type Quota = typeof Quota.Type
