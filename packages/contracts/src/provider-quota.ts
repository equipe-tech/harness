import { Schema } from 'effect'

export const MeterPercent = Schema.Natural.check(Schema.isLessThanOrEqualTo(100))

export const roundQuotaPercent = (percent: number): number =>
  percent <= 0 ? 0 : percent >= 100 ? 100 : Math.max(1, Math.min(99, Math.round(percent)))

const claudeFamilies = ['fable', 'opus', 'sonnet', 'haiku']

export const claudeModelFamily = (model: string): string | undefined => {
  const id = model
    .trim()
    .toLowerCase()
    .replaceAll(/\s+/gu, '-')
    .replace(/^claude-(?:\d+(?:[.-]\d+)*-)?/u, '')

  return claudeFamilies.find(
    (family) => id === family || id.startsWith(`${family}-`) || id === `${family}[1m]`,
  )
}

export const quotaAppliesToModel = (window: string | number, model: string): boolean => {
  const family = claudeFamilies.find((name) => window === `seven_day_${name}`)

  return family === undefined || family === claudeModelFamily(model)
}

export const Quota = Schema.Struct({
  usedPercent: MeterPercent,
  window: Schema.Union([Schema.Natural.check(Schema.isGreaterThan(0)), Schema.NonEmptyString]),
  resetsAt: Schema.Natural,
  observedAt: Schema.Natural,
})

export type Quota = typeof Quota.Type

export const ResumeSchedule = Schema.Struct({
  token: Schema.NonEmptyString,
  resetsAt: Schema.Natural.check(Schema.isLessThanOrEqualTo(8.64e15)),
})
