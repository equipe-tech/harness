import type { ModelChoice, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

export const ModelSettings = Schema.Struct({
  model: Schema.String,
  thinking: Schema.String,
  speed: Schema.String,
})

export type ModelSettings = typeof ModelSettings.Type

export type ChosenModel = ModelSettings & { readonly choice: ModelChoice | undefined }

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
): ChosenModel => {
  const wanted = settings ?? defaults

  const choice =
    models.find(({ id }) => id === wanted.model) ?? models.find(({ id }) => id === defaults.model)

  if (choice === undefined) {
    return { ...defaults, choice }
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
  }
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

export const sameModelSettings = (left: ModelSettings, right: ModelSettings) =>
  left.model === right.model && left.thinking === right.thinking && left.speed === right.speed
