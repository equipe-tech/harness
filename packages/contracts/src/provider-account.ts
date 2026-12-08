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

export const AccountUsage = Schema.Struct({
  provider: ProviderName,
  id: Schema.String,
  label: Schema.NonEmptyString,
  windows: Schema.NullOr(Schema.Array(Quota)),
})

export type AccountUsage = typeof AccountUsage.Type

export const ProviderUsage = Schema.Struct({ accounts: Schema.Array(AccountUsage) })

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
