import type { ModelChoice, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { accountSettings } from './model-accounts.ts'
import type { PickerAccount } from './model-accounts.ts'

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

const supported = (choices: ReadonlyArray<string>, candidates: ReadonlyArray<string>) =>
  candidates.find((candidate) => choices.includes(candidate)) ?? choices[0]

export const chosenModel = (
  models: ReadonlyArray<ModelChoice>,
  defaults: ModelSettings,
  settings: ModelSettings | null,
  accounts: ReadonlyArray<PickerAccount> = [],
): ChosenModel => {
  const wanted = settings ?? defaults

  const choice =
    models.find(({ id }) => id === wanted.model) ?? models.find(({ id }) => id === defaults.model)

  if (choice === undefined) {
    return { ...defaults, account: defaults.account ?? null, choice }
  }

  const { account, thinkingLevels } = accountSettings(accounts, choice, wanted.account)
  const thinking = supported(thinkingLevels, [wanted.thinking, defaults.thinking])

  const speed = supported(choice.speeds, [
    wanted.speed,
    ...(wanted.speed === 'ultrafast' ? ['fast'] : []),
    defaults.speed,
  ])

  return {
    choice: { ...choice, thinkingLevels },
    model: choice.id,
    thinking: thinking ?? defaults.thinking,
    speed: speed ?? defaults.speed,
    account,
  }
}

export const pickedModel = (
  models: ReadonlyArray<ModelChoice>,
  defaults: ModelSettings,
  current: ChosenModel,
  settings: ModelSettings,
  accounts: ReadonlyArray<PickerAccount>,
) => {
  const target = models.find(({ id }) => id === settings.model)

  if (!target) {
    return undefined
  }

  const account = current.choice?.provider === target.provider ? (settings.account ?? null) : null
  const next = chosenModel(models, defaults, { ...settings, account }, accounts)

  if (
    account !== next.account ||
    (target.thinkingLevels.length > 0 && !next.choice?.thinkingLevels.length)
  ) {
    return undefined
  }

  return next
}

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
