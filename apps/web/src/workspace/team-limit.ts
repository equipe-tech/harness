import type { ThreadId } from '@harness/contracts/ids'
import type { ProviderUsage } from '@harness/contracts/provider-account'
import type { Quota } from '@harness/contracts/provider-quota'
import { PausedMember } from '@harness/contracts/team-limit'
import type { TeamLimit } from '@harness/contracts/team-limit'
import { matchingQuota, ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Order, Schema } from 'effect'

import { quotaLimitName, quotaMoment } from '../settings/quota-window.ts'
import { counted } from './count-label.ts'

const warningMargin = 10

const LimitedMember = Schema.Struct({
  id: ThreadDetail.fields.id,
  provider: ThreadDetail.fields.provider,
})

export const LimitedMembers = Schema.Array(LimitedMember)

type Team = {
  readonly limit: TeamLimit
  readonly members: typeof LimitedMembers.Type
  readonly usage: ProviderUsage | undefined
  readonly now: number | null
}

type Account = {
  readonly provider: ThreadDetail['provider']
  readonly account: string
  readonly model: string
}

const providerOf = (members: Team['members'], thread: ThreadId) =>
  members.find(({ id }) => id === thread)?.provider

const accountLabel = (
  usage: ProviderUsage | undefined,
  { provider, account }: Omit<Account, 'model'>,
) => {
  const listed = usage?.accounts.filter((entry) => entry.provider === provider) ?? []
  const label = listed.length > 1 && listed.find(({ id }) => id === account)?.label

  return label ? `${provider} (${label})` : provider
}

export const PausedGroup = Schema.Struct({
  key: Schema.String,
  text: Schema.String,
  resetsAt: PausedMember.fields.resetsAt,
  members: Schema.Array(PausedMember),
})

export type PausedGroup = typeof PausedGroup.Type

export const pausedGroups = ({ limit, members, usage, now }: Team): ReadonlyArray<PausedGroup> => {
  const groups = Arr.groupBy(limit.paused, ({ thread, account, window }) =>
    JSON.stringify([providerOf(members, thread), account, window]),
  )

  return Object.entries(groups).map(([key, paused]) => {
    const [{ thread, account, window, percent }] = paused
    const provider = providerOf(members, thread)
    const name = provider ? accountLabel(usage, { provider, account }) : 'plan'
    const resetsAt = Math.max(...paused.map((member) => member.resetsAt))
    const resets = now !== null && resetsAt > now ? ` Resets ${quotaMoment(resetsAt, now)}.` : ''

    return {
      key,
      resetsAt,
      members: paused,
      text: `${counted(paused.length, 'agent')} paused at ${percent}% of the ${name} ${quotaLimitName(window)} limit.${resets}`,
    }
  })
}

const byUse = Order.mapInput(Order.Number, ({ usedPercent }: Quota) => -usedPercent)

const accountNotice = (
  { percent }: TeamLimit,
  usage: ProviderUsage,
  target: Account,
  now: number,
) => {
  const name = accountLabel(usage, target)
  const { windows, exhausted } = matchingQuota(usage, target, now, percent - warningMargin)

  if (!windows?.length) {
    return `${name} reports no plan limit, so its agents do not pause.`
  }

  const [highest] = exhausted.toSorted(byUse)

  if (!highest) {
    return undefined
  }

  const { window, usedPercent } = highest
  const use = `${name} ${quotaLimitName(window)} limit: ${usedPercent}% used by your whole account.`

  return usedPercent >= percent
    ? `${use} New team work pauses.`
    : `${use} The team pauses at ${percent}%.`
}

export const limitNotices = ({ limit, members, usage, now }: Team): ReadonlyArray<string> => {
  if (usage === undefined || now === null) {
    return []
  }

  const paused = new Set(limit.paused.map(({ account }) => account))

  const notices = limit.members.flatMap(({ thread, account, model }) => {
    const provider = providerOf(members, thread)

    return provider === undefined || account === undefined || paused.has(account)
      ? []
      : [accountNotice(limit, usage, { provider, account, model }, now)]
  })

  return Array.from(new Set(notices)).filter((notice) => notice !== undefined)
}
