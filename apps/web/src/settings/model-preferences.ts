import type { ModelChoice, NewChat } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

export const DefaultModel = Schema.Struct({
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  speed: Schema.NonEmptyString,
})

export type DefaultModel = typeof DefaultModel.Type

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

const savedPicker = (picker: ReadonlyArray<string> | null, shown: ReadonlyArray<string>) =>
  picker === null ? shown : [...picker, ...shown.filter((id) => !picker.includes(id))]

export const movedModel = (
  picker: ReadonlyArray<string> | null,
  shown: ReadonlyArray<string>,
  from: number,
  to: number,
) => {
  const moved = [...shown]

  moved.splice(to, 0, ...moved.splice(from, 1))

  const order = moved.values()

  return savedPicker(picker, shown).map((id) =>
    shown.includes(id) ? (order.next().value ?? id) : id,
  )
}

export const removedModel = (
  picker: ReadonlyArray<string> | null,
  shown: ReadonlyArray<string>,
  removed: string,
) => savedPicker(picker, shown).filter((id) => id !== removed)

export const addedModel = (
  picker: ReadonlyArray<string> | null,
  shown: ReadonlyArray<string>,
  added: string,
) => [...savedPicker(picker, shown).filter((id) => id !== added), added]

export const preferredNewChat = (data: NewChat, preferences: ModelPreferences): NewChat => {
  const models = pickerModels(data.models, preferences.picker)
  const wanted = preferences.default ?? data
  const [first] = models
  const listed = models.some(({ id }) => id === wanted.model)

  const model = listed || first === undefined ? wanted.model : first.id

  return { ...data, models, model, thinking: wanted.thinking, speed: wanted.speed }
}
