import { Schema } from 'effect'

import { InputId, RunId, ThreadId } from './ids.ts'
import type { ProviderName, ProviderUsage } from './provider-account.ts'
import { Quota, quotaAppliesToModel, ResumeSchedule } from './provider-quota.ts'
import { TeamLimitPause } from './team-limit.ts'
import { ThreadSequence } from './thread-event.ts'

export const SetQuotaResume = Schema.Struct({
  id: ThreadId,
  runId: RunId,
  stopSequence: ThreadSequence,
  change: Schema.TaggedUnion({
    Schedule: { resetsAt: ResumeSchedule.fields.resetsAt },
    Cancel: { token: Schema.NonEmptyString },
  }),
})

export type SetQuotaResume = typeof SetQuotaResume.Type

export const QuotaPause = Schema.Struct({
  account: Schema.NonEmptyString,
  runId: RunId,
  stopSequence: ThreadSequence,
  teamLimit: Schema.optionalKey(TeamLimitPause),
  schedule: Schema.optionalKey(
    Schema.Struct({ ...ResumeSchedule.fields, window: Schema.optionalKey(Quota.fields.window) }),
  ),
})

export const ContinueWithModel = Schema.Struct({
  id: ThreadId,
  runId: RunId,
  stopSequence: ThreadSequence,
  inputId: InputId.check(Schema.isMaxLength(100)),
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  speed: Schema.NonEmptyString,
})

export type ContinueWithModel = typeof ContinueWithModel.Type

export const matchingQuota = (
  usage: Pick<ProviderUsage, 'accounts'>,
  target: { readonly provider: ProviderName; readonly account: string; readonly model: string },
  now: number,
  limit = 100,
) => {
  const account = usage.accounts.find(
    ({ provider, id }) => provider === target.provider && id === target.account,
  )

  const health = account?.health

  const windows = account?.windows?.filter(
    (quota) =>
      quota.resetsAt > now &&
      quota.observedAt <= now &&
      quotaAppliesToModel(quota.window, target.model),
  )

  const exhausted = windows?.filter(({ usedPercent }) => usedPercent >= limit) ?? []
  const latest = exhausted.reduce((reset, quota) => Math.max(reset, quota.resetsAt), 0)

  return {
    health,
    windows,
    exhausted,
    resetsAt: health === undefined || health.status === 'Ready' ? latest : 0,
  }
}
