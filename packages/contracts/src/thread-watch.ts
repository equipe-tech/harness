import { Schema } from 'effect'

const day = 86_400

export const CheckTarget = Schema.Struct({
  kind: Schema.Literal('check'),
  command: Schema.NonEmptyString.check(Schema.isMaxLength(8192), Schema.isPattern(/\S/)),
  interval: Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3600 })),
})

export const WatchTimeout = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 * day }))

const WatchTarget = Schema.Union([CheckTarget])

export const WatchResult = Schema.Literals(['met', 'failed', 'broken', 'timedOut'])

export const WatchReport = Schema.Struct({ result: WatchResult, output: Schema.String })

export type WatchReport = typeof WatchReport.Type

const WatchOutcome = Schema.Struct({
  ...WatchReport.fields,
  exitCode: Schema.optionalKey(Schema.Int),
  finishedAt: Schema.Natural,
})

export type WatchOutcome = typeof WatchOutcome.Type

export const ThreadWatch = Schema.Struct({
  target: WatchTarget,
  startedAt: Schema.Natural,
  deadline: Schema.Natural,
  outcome: Schema.optionalKey(WatchOutcome),
})

export type ThreadWatch = typeof ThreadWatch.Type
