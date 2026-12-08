import type { AccountChoice } from '@harness/contracts/provider-account'
import type { ModelChoice, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

export const ModelSettings = Schema.Struct({
  model: Schema.String,
  thinking: Schema.String,
  speed: Schema.String,
  account: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

export type ModelSettings = typeof ModelSettings.Type

export type ChosenModel = Required<ModelSettings> & { readonly choice: ModelChoice | undefined }

export type ModelSummary = ModelSettings & {
  readonly provider: ThreadSummary['provider']
  readonly name?: string
}

const connectedAccount = (
  accounts: ReadonlyArray<AccountChoice>,
  provider: ThreadSummary['provider'],
  wanted: string | null | undefined,
) =>
  accounts.find(({ id, ...account }) => id === wanted && account.provider === provider)?.id ?? null

const supported = (choices: ReadonlyArray<string>, candidates: ReadonlyArray<string>) =>
  candidates.find((candidate) => choices.includes(candidate)) ?? choices[0]

export const chosenModel = (
  models: ReadonlyArray<ModelChoice>,
  defaults: ModelSettings,
  settings: ModelSettings | null,
  accounts: ReadonlyArray<AccountChoice> = [],
): ChosenModel => {
  const wanted = settings ?? defaults

  const choice =
    models.find(({ id }) => id === wanted.model) ?? models.find(({ id }) => id === defaults.model)

  if (choice === undefined) {
    return { ...defaults, account: defaults.account ?? null, choice }
  }

  const thinking = supported(choice.thinkingLevels, [wanted.thinking, defaults.thinking])

  const speed = supported(choice.speeds, [
    wanted.speed,
    ...(wanted.speed === 'ultrafast' ? ['fast'] : []),
    defaults.speed,
  ])

  return {
    choice,
    model: choice.id,
    thinking: thinking ?? defaults.thinking,
    speed: speed ?? defaults.speed,
    account: connectedAccount(accounts, choice.provider, wanted.account),
  }
}

export const providerAccounts = (
  accounts: ReadonlyArray<AccountChoice>,
  provider: ThreadSummary['provider'] | undefined,
) => accounts.filter((account) => account.provider === provider)

export const modelSummary = (
  chosen: ChosenModel,
  provider: ThreadSummary['provider'],
): ModelSummary => ({
  provider: chosen.choice?.provider ?? provider,
  model: chosen.model,
  name: chosen.choice?.name ?? chosen.model,
  thinking: chosen.thinking,
  speed: chosen.speed,
})
