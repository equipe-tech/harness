import type { ModelChoice, NewChat } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { savedOrder } from './item-order.ts'

const DefaultModel = Schema.Struct({
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  speed: Schema.NonEmptyString,
})

type DefaultModel = typeof DefaultModel.Type

export const ModelPreferences = Schema.Struct({
  default: Schema.NullOr(DefaultModel),
  picker: Schema.NullOr(Schema.Array(Schema.NonEmptyString)),
})

export type ModelPreferences = typeof ModelPreferences.Type

export const noModelPreferences: ModelPreferences = { default: null, picker: null }

export const pickerModels = (
  models: ReadonlyArray<ModelChoice>,
  picker: ReadonlyArray<string> | null,
) => {
  if (picker === null) {
    return models
  }

  const listed = picker.flatMap((id) => models.filter((model) => model.id === id))

  return listed.length === 0 ? models : listed
}

export const missingModels = (
  models: ReadonlyArray<ModelChoice>,
  picker: ReadonlyArray<string> | null,
) => {
  const shown = pickerModels(models, picker)

  return models.filter((model) => !shown.includes(model))
}

export const removedModel = (
  picker: ReadonlyArray<string> | null,
  shown: ReadonlyArray<string>,
  removed: string,
) => savedOrder(picker, shown).filter((id) => id !== removed)

export const addedModel = (
  picker: ReadonlyArray<string> | null,
  shown: ReadonlyArray<string>,
  added: string,
) => [...savedOrder(picker, shown).filter((id) => id !== added), added]

export const preferredNewChat = (data: NewChat, preferences: ModelPreferences): NewChat => {
  const models = pickerModels(data.models, preferences.picker)
  const wanted = preferences.default ?? data
  const [first] = models
  const listed = models.some(({ id }) => id === wanted.model)

  const model = listed || first === undefined ? wanted.model : first.id

  return { ...data, models, model, thinking: wanted.thinking, speed: wanted.speed }
}
