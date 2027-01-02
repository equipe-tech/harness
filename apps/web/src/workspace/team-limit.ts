import type { ThreadId } from '@harness/contracts/ids'
import type { ProviderUsage } from '@harness/contracts/provider-account'
import type { Quota } from '@harness/contracts/provider-quota'
import type { PausedMember, TeamLimit } from '@harness/contracts/team-limit'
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

export type PausedGroup = {
  readonly key: string
  readonly text: string
  readonly action: 'Schedule' | 'Cancel' | undefined
  readonly moment: string | undefined
  readonly members: ReadonlyArray<PausedMember>
}

const momentAfter = (at: number, now: number | null) =>
  now !== null && at > now ? quotaMoment(at, now) : undefined

const resumeText = (scheduled: boolean, moment: string | undefined, now: number | null) => {
  if (moment === undefined) {
    return scheduled && now !== null ? ' Waiting for quota.' : ''
  }

  return ` ${scheduled ? 'Resumes' : 'Resets'} ${moment}.`
}

export const pausedGroups = ({ limit, members, usage, now }: Team): ReadonlyArray<PausedGroup> => {
  const groups = Arr.groupBy(limit.paused, ({ thread, account, window, percent, schedule }) =>
    JSON.stringify([
      providerOf(members, thread),
      account,
      window,
      percent,
      schedule !== undefined,
      schedule && momentAfter(schedule.resetsAt, now),
    ]),
  )

  const rows = new Map<string, number>()

  return Object.values(groups).map((paused) => {
    const [{ thread, account, window, percent, schedule }] = paused
    const provider = providerOf(members, thread)
    const name = provider ? accountLabel(usage, { provider, account }) : 'plan'
    const scheduled = schedule !== undefined
    const resetsAt = schedule?.resetsAt ?? Math.max(...paused.map((member) => member.resetsAt))
    const moment = momentAfter(resetsAt, now)
    const key = JSON.stringify([provider, account, window, percent])
    const row = rows.get(key) ?? 0

    rows.set(key, row + 1)

    return {
      key: `${key}:${row}`,
      action: scheduled ? 'Cancel' : moment === undefined ? undefined : 'Schedule',
      moment,
      members: paused,
      text: `${counted(paused.length, 'agent')} paused at ${percent}% of the ${name} ${quotaLimitName(window)} limit.${resumeText(scheduled, moment, now)}`,
    }
  })
}

const windowKey = (provider: Account['provider'], account: string, window: Quota['window']) =>
  JSON.stringify([provider, account, window])

const byUse = Order.mapInput(Order.Number, ({ usedPercent }: Quota) => -usedPercent)

const accountNotice = (
  { percent }: TeamLimit,
  usage: ProviderUsage,
  target: Account,
  now: number,
  paused: ReadonlySet<string>,
) => {
  const { provider, account } = target
  const name = accountLabel(usage, target)
  const listed = usage.accounts.find((entry) => entry.provider === provider && entry.id === account)

  if (listed?.windows?.length === 0) {
    return `${name} has not reported a plan limit, so its agents do not pause.`
  }

  const latest = Math.max(now, ...(listed?.windows ?? []).map(({ observedAt }) => observedAt))
  const { exhausted } = matchingQuota(usage, target, latest, percent - warningMargin)

  const [highest] = exhausted
    .filter(({ window }) => !paused.has(windowKey(provider, account, window)))
    .toSorted(byUse)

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

  const paused = new Set(
    limit.paused.flatMap(({ thread, account, window }) => {
      const provider = providerOf(members, thread)

      return provider ? [windowKey(provider, account, window)] : []
    }),
  )

  const notices = limit.members.flatMap(({ thread, account, model }) => {
    const provider = providerOf(members, thread)

    return provider === undefined || account === undefined
      ? []
      : [accountNotice(limit, usage, { provider, account, model }, now, paused)]
  })

  return Array.from(new Set(notices)).filter((notice) => notice !== undefined)
}
