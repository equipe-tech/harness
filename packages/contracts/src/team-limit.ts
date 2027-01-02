import { Schema } from 'effect'

import { RunId, ThreadId } from './ids.ts'
import { Quota, ResumeSchedule } from './provider-quota.ts'

export const teamLimitRange = { minimum: 10, maximum: 95 }

export const TeamLimitPercent = Schema.Int.check(Schema.isBetween(teamLimitRange))

export const TeamLimitPause = Schema.Struct({
  percent: TeamLimitPercent,
  account: Schema.NonEmptyString,
  window: Quota.fields.window,
  resetsAt: Quota.fields.resetsAt,
})

export type TeamLimitPause = typeof TeamLimitPause.Type

export const PausedMember = Schema.Struct({
  ...TeamLimitPause.fields,
  thread: ThreadId,
  runId: RunId,
  stopSequence: Schema.Natural,
  schedule: Schema.optionalKey(ResumeSchedule),
})

export type PausedMember = typeof PausedMember.Type

export const TeamLimit = Schema.Struct({
  percent: TeamLimitPercent,
  members: Schema.Array(
    Schema.Struct({
      thread: ThreadId,
      account: Schema.optionalKey(Schema.NonEmptyString),
      model: Schema.NonEmptyString,
    }),
  ),
  paused: Schema.Array(PausedMember),
})

export type TeamLimit = typeof TeamLimit.Type
