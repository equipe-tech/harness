import { Schema } from 'effect'

export const MeterPercent = Schema.Natural.check(Schema.isLessThanOrEqualTo(100))

export const Quota = Schema.Struct({
  usedPercent: MeterPercent,
  window: Schema.Union([Schema.Natural.check(Schema.isGreaterThan(0)), Schema.NonEmptyString]),
  resetsAt: Schema.Natural,
  observedAt: Schema.Natural,
})

export type Quota = typeof Quota.Type
