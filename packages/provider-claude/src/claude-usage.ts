import type { AccountHealth, ProviderProbe } from '@harness/contracts/provider-account'
import { Option, Schema } from 'effect'

import type { ClaudeAccount } from './claude-accounts.ts'
import { claudeModels } from './claude-models.ts'
import { planWindows } from './claude-quota.ts'
import { CliModel } from './cli-protocol.ts'
import { accountKey } from './recorded-account.ts'

const readInitialization = Schema.decodeUnknownOption(
  Schema.Struct({
    account: Schema.optionalKey(
      Schema.Struct({
        email: Schema.optionalKey(Schema.String),
        orgId: Schema.optionalKey(Schema.String),
        organization: Schema.optionalKey(Schema.String),
        apiProvider: Schema.optionalKey(Schema.String),
        subscriptionType: Schema.optionalKey(Schema.Unknown),
      }),
    ),
    models: Schema.Array(Schema.Unknown),
  }),
)

const readModel = Schema.decodeUnknownOption(
  Schema.Struct({
    ...CliModel.fields,
    supportsEffort: Schema.optionalKey(Schema.Boolean),
    supportedEffortLevels: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
)

const supportedModels = (rows: ReadonlyArray<unknown>): NonNullable<AccountHealth['models']> => {
  const supported = new Map<string, Set<string>>()

  for (const row of rows) {
    const model = Option.getOrUndefined(readModel(row))

    if (!model || model.supportsEffort === false) {
      continue
    }

    const id = model.resolvedModel ?? model.value
    const levels = model.supportedEffortLevels

    if (levels) {
      supported.set(id, new Set(levels))
    }
  }

  return claudeModels.flatMap((model) => {
    const levels = supported.get(model.id)

    if (model.retired || !levels) {
      return []
    }

    const thinkingLevels = model.thinkingLevels.filter((level) => levels.has(level))

    return thinkingLevels.length ? [{ id: model.id, thinkingLevels }] : []
  })
}

const isPlan = Schema.is(Schema.Literals(['pro', 'max', 'team', 'enterprise']))

type InitializedAccount = {
  readonly email?: string
  readonly orgId?: string
  readonly organization?: string
}

const identity = (account: InitializedAccount, expected: ClaudeAccount) => {
  const email = account.email ?? expected.label

  if (account.orgId !== undefined) {
    return accountKey(email, account.orgId) === expected.id ? 'Verified' : 'Mismatch'
  }

  if (email.trim().toLowerCase() !== expected.label.trim().toLowerCase()) {
    return 'Mismatch'
  }

  const renamed =
    account.organization !== undefined &&
    expected.organization !== undefined &&
    account.organization !== expected.organization

  return renamed ? 'Mismatch' : 'Unverified'
}

export const initializeUsage = (value: unknown, expected: ClaudeAccount) => {
  const initialized = Option.getOrUndefined(readInitialization(value))

  if (!initialized) {
    return { status: 'Unavailable' } as const
  }

  const { account = {} } = initialized

  if (account.apiProvider !== undefined && account.apiProvider !== 'firstParty') {
    return { status: 'Unsupported' } as const
  }

  const matched = identity(account, expected)

  if (matched === 'Mismatch') {
    return { status: 'SignedOut' } as const
  }

  return {
    status: 'Ready',
    verified: matched === 'Verified',
    models: supportedModels(initialized.models),
    plan: account.subscriptionType,
  } as const
}

const readUsage = Schema.decodeUnknownOption(
  Schema.Struct({
    subscription_type: Schema.optionalKey(Schema.Unknown),
    rate_limits_available: Schema.optionalKey(Schema.Boolean),
    rate_limits: Schema.optionalKey(Schema.Unknown),
  }),
)

export const usageReport = (
  value: unknown,
  initialized: Extract<ReturnType<typeof initializeUsage>, { status: 'Ready' }>,
  version: string,
  checkedAt: number,
): ProviderProbe => {
  const usage = Option.getOrUndefined(readUsage(value))
  const plan = usage?.subscription_type ?? initialized.plan

  const unsupported = usage?.rate_limits_available === false
  const windows = unsupported ? [] : planWindows(usage?.rate_limits, checkedAt)

  return {
    windows,
    health: {
      status: unsupported ? 'Unsupported' : windows.length ? 'Ready' : 'Unavailable',
      checkedAt,
      version,
      ...(isPlan(plan) && { plan }),
      models: initialized.models,
    },
  }
}

export const controlFailure = (error: unknown): AccountHealth['status'] => {
  if (typeof error !== 'string') {
    return 'Unavailable'
  }

  if (/\b429\b|rate[_ -]?limit(?:ed| exceeded|_error)\b|too many requests/iu.test(error)) {
    return 'RateLimited'
  }

  if (/\b401\b|unauthorized|not (?:logged|signed) in|authentication_error/iu.test(error)) {
    return 'SignedOut'
  }

  if (
    /unsupported|not supported|unknown (?:control )?request|unrecognized (?:control )?request/iu.test(
      error,
    )
  ) {
    return 'Unsupported'
  }

  return 'Unavailable'
}
