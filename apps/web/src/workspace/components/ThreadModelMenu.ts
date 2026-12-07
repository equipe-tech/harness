import { ThreadId } from '@harness/contracts/ids'
import {
  ThreadSettingsError,
  ThreadSummary,
  UpdateThreadSettings,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { GetNewChat } from '../../queries/GetNewChat.ts'
import { modelLabel, modelMenu } from '../model-menu.ts'
import { chosenModel, ModelSettings, modelSummary, sameModelSettings } from '../model-settings.ts'
import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'

const SettingsFailure = Schema.Union([
  WorkspaceError.fields.reason,
  ThreadSettingsError.fields.reason,
])

type SettingsFailure = typeof SettingsFailure.Type

export class ChangeThreadSettings extends Command.Service<ChangeThreadSettings>()(
  'workspace/ChangeThreadSettings',
  {
    args: UpdateThreadSettings.fields,
    error: Schema.Union([WorkspaceError, ThreadSettingsError]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) =>
        client
          .UpdateThreadSettings(request)
          .pipe(
            Effect.mapError((error) =>
              error instanceof ThreadSettingsError ? error : workspaceFailure(error),
            ),
          )
    }),
  )
}

const failureCopy = new Map<SettingsFailure, string>([
  ['OpenRun', 'Change the model after the run ends.'],
  ['InvalidModel', 'This model is not available.'],
  ['InvalidThinking', 'This thinking level is not available for the model.'],
  ['InvalidSpeed', 'This speed is not available for the model.'],
  ['InvalidSettings', 'This thread folder is no longer available.'],
  ['NotFound', 'This thread is no longer available.'],
  ['Busy', 'This thread is busy. Try again.'],
  ['Unauthorized', 'Unlock Harness again to change the model.'],
  ['ReadOnly', 'This workspace is read-only.'],
])

const failureText = (reason: SettingsFailure) =>
  failureCopy.get(reason) ?? 'Could not change the model. Try again.'

export const ThreadModelMenuMessage = UiSchema.TaggedEnum({
  RequestedOpenMenu: {},
  RequestedCloseMenu: {},
  EditedMenuSearch: { text: Schema.String },
  PickedModelSettings: { settings: ModelSettings },
  SavedModelSettings: { settings: ModelSettings },
  FailedModelSettings: { settings: ModelSettings, reason: SettingsFailure },
})

const queries = { choices: { query: GetNewChat, args: () => ({}) } }

const ThreadModelMenuDef = Html.component({
  name: 'ThreadModelMenu',
  props: Schema.Struct({
    id: ThreadId,
    provider: ThreadSummary.fields.provider,
    ...ModelSettings.fields,
    editable: Schema.Boolean,
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    search: Schema.String,
    pending: Schema.NullOr(ModelSettings),
    failure: Schema.NullOr(SettingsFailure),
  }),
  message: ThreadModelMenuMessage,
  queries,
})

const picked = ThreadModelMenuDef.update('PickedModelSettings', ($, { settings }) => {
  const { choices } = $.queries

  if (!$.props.editable || !AsyncResult.isSuccess(choices)) {
    return $.model
  }

  const { model, thinking, speed } = chosenModel(choices.value.models, $.props, settings)
  const next = { model, thinking, speed }

  if (sameModelSettings(next, $.model.pending ?? $.props)) {
    return $.model
  }

  return $.evolve({ pending: next, failure: null }).run(
    ChangeThreadSettings.make({ id: $.props.id, ...next }).pipe(
      Command.match({
        onSuccess: () => ThreadModelMenuMessage.SavedModelSettings({ settings: next }),
        onFailure: ({ reason }) =>
          ThreadModelMenuMessage.FailedModelSettings({ settings: next, reason }),
      }),
    ),
  )
})

const isPending = (pending: ModelSettings | null, settings: ModelSettings) =>
  pending !== null && sameModelSettings(pending, settings)

export const ThreadModelMenuNoDeps = ThreadModelMenuDef.make({
  init: () => ({ open: false, search: '', pending: null, failure: null }),
  update: {
    RequestedOpenMenu: ($) => $.evolve({ open: true, search: '' }),
    RequestedCloseMenu: ($) => $.evolve({ open: false, search: '' }),
    EditedMenuSearch: ($, { text }) => $.evolve({ search: text }),
    PickedModelSettings: picked,
    SavedModelSettings: ($, { settings }) =>
      isPending($.model.pending, settings) ? $.evolve({ pending: null }) : $.model,
    FailedModelSettings: ($, { settings, reason }) =>
      isPending($.model.pending, settings) ? $.evolve({ pending: null, failure: reason }) : $.model,
  },
  view: (h, model) => {
    const { choices } = h.queries

    if (!AsyncResult.isSuccess(choices)) {
      return modelLabel(h, h.props)
    }

    const chosen = chosenModel(choices.value.models, h.props, model.pending)

    return modelMenu(h, {
      key: 'model',
      models: choices.value.models,
      chosen,
      summary: modelSummary(chosen, h.props.provider),
      open: model.open && h.props.editable,
      search: model.search,
      disabled: !h.props.editable,
      notice: model.failure === null ? undefined : failureText(model.failure),
      picked: (settings) => ThreadModelMenuMessage.PickedModelSettings({ settings }),
      requestedOpen: () => ThreadModelMenuMessage.RequestedOpenMenu(),
      requestedClose: () => ThreadModelMenuMessage.RequestedCloseMenu(),
      editedSearch: (text) => ThreadModelMenuMessage.EditedMenuSearch({ text }),
    })
  },
})

export const ThreadModelMenu = ThreadModelMenuNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetNewChat.layer, ChangeThreadSettings.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
