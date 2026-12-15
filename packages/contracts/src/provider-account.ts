import { Schema } from 'effect'

import { Quota } from './provider-quota.ts'

export const ProviderName = Schema.Literals(['Claude', 'Codex'])

export type ProviderName = typeof ProviderName.Type

export const AccountChoice = Schema.Struct({
  provider: ProviderName,
  id: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
})

export type AccountChoice = typeof AccountChoice.Type

const AccountHealth = Schema.Struct({
  status: Schema.Literals([
    'Ready',
    'Unavailable',
    'SignedOut',
    'Unsupported',
    'RateLimited',
    'Incompatible',
  ]),
  checkedAt: Schema.Natural,
  soleWindowMinutes: Schema.optionalKey(Schema.Natural.check(Schema.isGreaterThan(0))),
  lastSuccessAt: Schema.optionalKey(Schema.Natural),
  retryAt: Schema.optionalKey(Schema.Natural),
  plan: Schema.optionalKey(Schema.NonEmptyString),
  version: Schema.optionalKey(Schema.NonEmptyString),
  models: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.NonEmptyString,
        thinkingLevels: Schema.Array(Schema.NonEmptyString),
      }),
    ),
  ),
})

export type AccountHealth = typeof AccountHealth.Type

export type ProviderProbe = {
  readonly windows: ReadonlyArray<Quota>
  readonly health: AccountHealth
}

const ProviderIssue = Schema.Struct({
  provider: ProviderName,
  status: Schema.Literals(['SignedOut', 'Unavailable', 'Incompatible']),
  version: Schema.optionalKey(Schema.NonEmptyString),
})

export type ProviderIssue = typeof ProviderIssue.Type

export const AccountUsage = Schema.Struct({
  provider: ProviderName,
  id: Schema.String,
  label: Schema.NonEmptyString,
  windows: Schema.NullOr(Schema.Array(Quota)),
  health: Schema.optionalKey(AccountHealth),
})

export type AccountUsage = typeof AccountUsage.Type

export const ProviderUsage = Schema.Struct({
  accounts: Schema.Array(AccountUsage),
  issues: Schema.optionalKey(Schema.Array(ProviderIssue)),
})

export type ProviderUsage = typeof ProviderUsage.Type

export const AccountTarget = Schema.Struct({
  provider: ProviderName,
  account: Schema.NonEmptyString,
})

export type AccountTarget = typeof AccountTarget.Type

export const AccountSignIn = Schema.TaggedUnion({
  Prompted: { url: Schema.String, code: Schema.optionalKey(Schema.String) },
  SignedIn: { account: AccountChoice },
})

export type AccountSignIn = typeof AccountSignIn.Type
