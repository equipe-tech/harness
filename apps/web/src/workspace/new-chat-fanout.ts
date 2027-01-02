import { InputId } from '@harness/contracts/ids'
import type { Checkout, ModelChoice, NewChat } from '@harness/contracts/workspace-rpc'
import { Equal, Struct } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import { emptyAttachments } from './attachment-draft.ts'
import { closedTrigger } from './composer-trigger.ts'
import { emptyMessage, withoutFileChips } from './message-draft.ts'
import { isSignedOut } from './model-accounts.ts'
import type { ChosenModel } from './model-settings.ts'
import { checkoutChoice, currentCheckout } from './new-chat-checkout.ts'
import { NewChatDef, NewChatEvents, shownProject } from './new-chat-definition.ts'
import type { NewChatUpdate } from './new-chat-definition.ts'
import { newChatDraft } from './new-chat-draft.ts'
import {
  chatChoices,
  closedMenu,
  newChatModel,
  pickedChatSettings,
  retriedCreate,
} from './new-chat-state.ts'
import type { NewChatModel } from './new-chat-state.ts'
import { newChatSubmission } from './new-chat-submission.ts'

const settingsOf = (chosen: ChosenModel) =>
  Struct.pick(chosen, ['model', 'thinking', 'speed', 'account'])

export const fanoutModels = (data: NewChat, model: NewChatModel): ReadonlyArray<ChosenModel> =>
  model.fanout === null
    ? [newChatModel(data, model)]
    : model.fanout.models.map((settings) => newChatModel(data, { ...model, settings }))

const shownCheckout = ($: NewChatUpdate) =>
  currentCheckout($.queries.checkout, shownProject($) ?? undefined)

const withFanout = (
  $: NewChatUpdate,
  settings: NewChatModel['settings'],
  fanout: NewChatModel['fanout'],
) => {
  const checkout = shownCheckout($)
  const next = { ...$.model, fanout }

  const sent = $.model.fanout?.submitted.find(({ model }) => model === settings?.model)

  const moved = !Equal.equals(checkoutChoice(checkout, $.model), checkoutChoice(checkout, next))

  return $.evolve({
    settings,
    fanout,
    addsModel: false,
    error: null,
    ...(fanout === null && sent && { submitted: sent }),
    ...(moved && { message: withoutFileChips($.model.message) }),
  })
}

const picksFrom = ({ props, queries }: NewChatUpdate, model: NewChatModel, chosen: ChosenModel) => {
  const settings = settingsOf(chosen)

  return (id: string) =>
    pickedChatSettings(
      { props, queries, model: { ...model, settings } },
      { ...settings, model: id },
    )
}

const submittedStarts = ({ fanout, submitted }: NewChatModel) =>
  fanout?.submitted ?? (submitted === null ? [] : [submitted])

const addedModel = ($: NewChatUpdate, data: NewChat, id: string) => {
  const active = newChatModel(data, $.model)
  const provider = data.models.find((choice) => choice.id === id)?.provider

  const like = fanoutModels(data, $.model).findLast(({ choice }) => choice?.provider === provider)

  return picksFrom($, $.model, like ?? active)(id)
}

const toggledModel = ($: NewChatUpdate, data: NewChat, id: string) => {
  const { model } = $
  const active = newChatModel(data, model)
  const current = fanoutModels(data, model)
  const kept = current.filter((chosen) => chosen.model !== id)
  const submitted = submittedStarts(model)

  if (kept.length < current.length) {
    const settings = kept.find((chosen) => chosen.model === active.model) ?? kept.at(-1) ?? active

    return withFanout(
      $,
      settingsOf(settings),
      kept.length > 1 ? { models: kept.map(settingsOf), submitted } : null,
    )
  }

  const added = addedModel($, data, id)

  return added === undefined
    ? $.evolve({ addsModel: false })
    : withFanout($, added, { models: [...current.map(settingsOf), added], submitted })
}

export const pickedModelChoice = NewChatDef.update('PickedModel', ($, { model: id, adds }) => {
  const { model, props, queries } = $
  const loaded = queries.newChat

  if (model.sending || !AsyncResult.isSuccess(loaded)) {
    return model
  }

  const data = chatChoices(loaded.value, props.models, queries.usage)

  if (adds ?? model.addsModel) {
    return toggledModel($, data, id)
  }

  const picked = picksFrom($, model, newChatModel(data, model))(id)

  return picked === undefined ? model : withFanout($, picked, null)
})

export const pickedModelSettings = NewChatDef.update('PickedModelSettings', ($, { settings }) => {
  const picked = pickedChatSettings($, settings)
  const { fanout } = $.model

  return picked === undefined
    ? $.model
    : $.evolve({
        settings: picked,
        error: null,
        fanout: fanout && {
          ...fanout,
          models: fanout.models.map((entry) => (entry.model === picked.model ? picked : entry)),
        },
      })
})

type Usage = NewChatUpdate['queries']['usage']

const lacksAccount = (data: NewChat, { provider }: ModelChoice, usage: Usage) =>
  AsyncResult.isSuccess(usage) &&
  !data.accounts.some((account) => account.provider === provider) &&
  usage.value.issues?.some(
    (issue) => issue.provider === provider && issue.status === 'SignedOut',
  ) === true

const modelIssue = (
  data: NewChat,
  { model, choice, account }: ChosenModel,
  usage: Usage,
  images: number,
) => {
  if (choice === undefined) {
    return `${model} is not available. Choose other models.`
  }

  if (isSignedOut(data.accounts, choice, account) || lacksAccount(data, choice, usage)) {
    return `${choice.name} needs a ${choice.provider} account. Sign in again or choose other models.`
  }

  return images > 0 && choice.imageInput !== true
    ? `${choice.name} does not accept images.`
    : undefined
}

export const fanoutIssue = (
  data: NewChat,
  model: NewChatModel,
  checkout: Checkout | undefined,
  usage: Usage,
) => {
  if (model.fanout === null) {
    return undefined
  }

  if (checkout !== undefined && checkout._tag !== 'NewWorktree') {
    return 'Several models need a Git project with a commit. Each one gets its own worktree.'
  }

  return fanoutModels(data, model)
    .map((chosen) => modelIssue(data, chosen, usage, model.images.length))
    .find((issue) => issue !== undefined)
}

export const acceptsImages = (data: NewChat, model: NewChatModel) =>
  fanoutModels(data, model).every(({ choice }) => choice?.imageInput === true)

const fanoutStarts = (
  newInputId: InputId,
  model: NewChatModel,
  data: NewChat,
  project: string,
  checkout: Checkout,
) =>
  fanoutModels(data, model).map((chosen, index) => {
    const request = newChatSubmission(
      InputId.make(`${newInputId}-${index}`),
      { ...model, settings: settingsOf(chosen), submitted: null },
      data,
      project,
      checkout,
    )

    const sent = model.fanout?.submitted.find((entry) => retriedCreate(entry, request) === entry)

    return { request: sent ?? request, name: chosen.choice?.name ?? chosen.model }
  })

export const submittedFanout = (
  $: NewChatUpdate,
  newInputId: InputId,
  data: NewChat,
  project: string,
  checkout: Checkout,
) => {
  const { model } = $
  const starts = fanoutStarts(newInputId, model, data, project, checkout)
  const submitted = starts.map(({ request }) => request)
  const fanout = model.fanout && { ...model.fanout, submitted }
  const draft = newChatDraft({ ...model, fanout }, project)

  return draft === null
    ? model
    : $.evolve({
        ...emptyAttachments,
        ...closedMenu,
        message: emptyMessage,
        trigger: closedTrigger,
        branchName: null,
        existingBranch: null,
        submitted: null,
        error: null,
        fanout: model.fanout && { ...model.fanout, submitted: [] },
      }).emit(NewChatEvents.SubmittedFanout({ draft, starts }))
}
