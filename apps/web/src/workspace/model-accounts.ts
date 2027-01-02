import type { AccountUsage, ProviderUsage } from '@harness/contracts/provider-account'
import { quotaAppliesToModel } from '@harness/contracts/provider-quota'
import type { Quota } from '@harness/contracts/provider-quota'
import type { ModelChoice, NewChat, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Array } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import {
  currentWindows,
  quotaTime,
  quotaTimestamp,
  quotaWindowLabel,
} from '../settings/quota-window.ts'

export type PickerAccount = NewChat['accounts'][number] & {
  readonly health?: AccountUsage['health']
}

export const pickerAccounts = (
  accounts: NewChat['accounts'],
  usage: AsyncResult.AsyncResult<ProviderUsage, WorkspaceError>,
): ReadonlyArray<PickerAccount> => {
  if (!AsyncResult.isSuccess(usage) || usage.waiting) {
    return accounts
  }

  return accounts.map((account) => {
    const report = usage.value.accounts.find(
      ({ id, provider }) => id === account.id && provider === account.provider,
    )

    if (report === undefined) {
      return account
    }

    if (report.health?.status === 'SignedOut') {
      return { ...account, health: report.health, windows: [] }
    }

    const windows = currentWindows(report.windows, usage.timestamp).filter(
      ({ observedAt }) => observedAt <= usage.timestamp,
    )

    return { ...account, health: report.health, windows }
  })
}

const modelQuota = (account: Pick<PickerAccount, 'windows'>, model: string) =>
  account.windows?.reduce<Quota | undefined>((highest, quota) => {
    if (!quotaAppliesToModel(quota.window, model)) {
      return highest
    }

    if (highest === undefined || quota.usedPercent > highest.usedPercent) {
      return quota
    }

    return quota.usedPercent === 100 && quota.resetsAt > highest.resetsAt ? quota : highest
  }, undefined)

const modelAccount = (
  accounts: ReadonlyArray<PickerAccount>,
  choice: ModelChoice,
  selected: string | null,
) => {
  const connected = accounts.filter(({ provider }) => provider === choice.provider)

  if (selected !== null) {
    return connected.find(({ id }) => id === selected)
  }

  const active = connected.filter((account) => account.health?.status !== 'SignedOut')

  return (
    active.find((account) => modelQuota(account, choice.id)?.usedPercent !== 100) ??
    active[0] ??
    connected[0]
  )
}

export const isSignedOut = (
  accounts: ReadonlyArray<PickerAccount>,
  choice: ModelChoice,
  selected: string | null,
) => modelAccount(accounts, choice, selected)?.health?.status === 'SignedOut'

export const draftQuota = (data: NewChat, choice: ModelChoice, selected: string | null) => {
  const account = modelAccount(data.accounts, choice, selected)

  if (account?.windows !== undefined || selected !== null) {
    return account && modelQuota(account, choice.id)
  }

  if (!account && choice.provider === 'Claude' && data.anonymousClaudeWindows) {
    return modelQuota({ windows: data.anonymousClaudeWindows }, choice.id)
  }

  const fallback = data.quotas[choice.provider]

  return fallback && quotaAppliesToModel(fallback.window, choice.id) ? fallback : undefined
}

const accountLevels = (choice: ModelChoice, account: PickerAccount | undefined) => {
  const health = account?.health

  const capability =
    health?.status === 'SignedOut' ? undefined : health?.models?.find(({ id }) => id === choice.id)

  return capability === undefined
    ? choice.thinkingLevels
    : Array.intersection(choice.thinkingLevels, capability.thinkingLevels)
}

export const accountSettings = (
  accounts: ReadonlyArray<PickerAccount>,
  choice: ModelChoice,
  wanted: string | null | undefined,
) => {
  const selected = modelAccount(accounts, choice, wanted ?? null)

  return {
    account: wanted ? (selected?.id ?? null) : null,
    thinkingLevels: accountLevels(choice, selected),
  }
}

const healthLabels = new Map([
  ['RateLimited', 'Rate limited'],
  ['SignedOut', 'Signed out'],
  ['Unavailable', 'Unavailable'],
  ['Incompatible', 'Incompatible'],
  ['Unsupported', 'Unknown'],
])

const resetSummary = (at: number) =>
  quotaTimestamp(at) ? `Resets ${quotaTime(at)}` : 'Limit reached'

export const accountSummary = (
  account: PickerAccount | undefined,
  model: string,
): string | undefined => {
  if (account === undefined) {
    return undefined
  }

  const quota = modelQuota(account, model)

  if (quota === undefined) {
    return account.health && healthLabels.get(account.health.status)
  }

  if (quota.usedPercent === 100) {
    return resetSummary(quota.resetsAt)
  }

  return `${100 - quota.usedPercent}% left · ${quotaWindowLabel(quota.window)}`
}

export const availabilitySummary = (
  accounts: ReadonlyArray<PickerAccount>,
  model: ModelChoice,
  selected: string | null,
) => {
  const current = modelAccount(accounts, model, selected)

  if (selected !== null || !current || modelQuota(current, model.id)?.usedPercent !== 100) {
    return accountSummary(current, model.id)
  }

  const active = accounts.filter(({ health }) => health?.status !== 'SignedOut')

  const earliest = Math.min(
    ...active.map((account) => modelQuota(account, model.id)?.resetsAt ?? Infinity),
  )

  return resetSummary(earliest)
}
