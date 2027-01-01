import { ThreadId } from '@harness/contracts/ids'
import { claudeModelFamily, Quota } from '@harness/contracts/provider-quota'
import { ThreadSettingsError } from '@harness/contracts/thread-settings'
import { ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ModelChoice, NewChat, ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { GetNewChat } from '../../queries/GetNewChat.ts'
import { GetProviderUsage } from '../../queries/GetProviderUsage.ts'
import { GetThread } from '../../queries/GetThread.ts'
import { WatchWorkspace } from '../../queries/WatchWorkspace.ts'
import { pickerModels } from '../../settings/model-preferences.ts'
import { accountGuidance, checkoutFailureText } from '../checkout-failure.ts'
import { pickerAccounts } from '../model-accounts.ts'
import { modelLabel, modelMenu } from '../model-menu.ts'
import { chosenModel, ModelSettings, modelSummary, pickedModel } from '../model-settings.ts'
import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'
import { PickedSettings } from '../side-chat-messages.ts'

export const SettingsFailure = Schema.Union([
  WorkspaceError.fields.reason,
  ThreadSettingsError.fields.reason,
])

export type SettingsFailure = typeof SettingsFailure.Type

const SettingsField = Schema.Literals(['model', 'thinking', 'speed', 'account'])

const metersFor = (
  { meters, provider, account, model }: ThreadDetail,
  next: Pick<ThreadDetail, 'provider' | 'model'> & { readonly account: string | null | undefined },
) => {
  if (meters?.quota === undefined) {
    return meters
  }

  const { quota: _quota, ...rest } = meters

  return next.provider === provider &&
    (next.account ?? undefined) === account &&
    claudeModelFamily(next.model) === claudeModelFamily(model)
    ? meters
    : rest
}

export class ChangeThreadSettings extends Command.Service<ChangeThreadSettings>()(
  'workspace/ChangeThreadSettings',
  {
    args: {
      id: ThreadId,
      provider: ThreadSummary.fields.provider,
      imageInput: Schema.Boolean,
      ...ModelSettings.fields,
      changed: Schema.Array(SettingsField),
    },
    error: Schema.Union([WorkspaceError, ThreadSettingsError]),
    mode: 'queue',
    group: ['id'],
    optimistic: ({ id, provider, imageInput, model, thinking, speed, account, changed }) => [
      GetThread.patchAll((value, args) => {
        if (args.id !== id || args.preview) {
          return value
        }

        const { account: saved, meters: _meters, ...thread } = value
        const selected = changed.includes('account') ? account : saved
        const meters = metersFor(value, { provider, model, account: selected })

        return {
          ...thread,
          provider,
          imageInput,
          model,
          thinking,
          speed,
          ...(selected && { account: selected }),
          ...(meters && { meters }),
        }
      }),
      WatchWorkspace.patch({}, (workspace) => ({
        ...workspace,
        threads: workspace.threads.map((thread) =>
          thread.id === id ? { ...thread, provider } : thread,
        ),
      })),
    ],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return ({ id, changed, ...settings }) =>
        client
          .UpdateThreadSettings({
            id,
            ...(changed.includes('model') && { model: settings.model }),
            ...(changed.includes('thinking') && { thinking: settings.thinking }),
            ...(changed.includes('speed') && { speed: settings.speed }),
            ...(changed.includes('account') && { account: settings.account ?? null }),
          })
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
  ['InvalidAccount', accountGuidance],
  ['InvalidSettings', 'This thread folder is no longer available.'],
  ['NotFound', 'This thread is no longer available.'],
  ['Busy', 'This thread is busy. Try again.'],
  ['Unauthorized', 'Unlock Harness again to change the model.'],
  ['ReadOnly', 'This workspace is read-only.'],
])

export const settingsFailureText = (reason: SettingsFailure) =>
  checkoutFailureText(reason) ?? failureCopy.get(reason) ?? 'Could not change the model. Try again.'

export const ThreadModelMenuMessage = UiSchema.TaggedEnum({
  RequestedOpenMenu: {},
  RequestedCloseMenu: {},
  EditedMenuSearch: { text: Schema.String },
  PickedModelSettings: { settings: ModelSettings },
  SettledModelSettings: { revision: Schema.Number, failure: Schema.NullOr(SettingsFailure) },
})

export const SettingsSave = Schema.Struct({
  saving: Schema.Boolean,
  failure: Schema.NullOr(SettingsFailure),
})

export const idleSettingsSave: typeof SettingsSave.Type = { saving: false, failure: null }

export const ThreadModelMenuEvents = UiSchema.TaggedEnum({
  ChangedSave: SettingsSave.fields,
  RequestedOpen: { open: Schema.Boolean },
  PickedUnsent: PickedSettings.fields,
})

const ThreadModelMenuDef = Html.component({
  name: 'ThreadModelMenu',
  props: Schema.Struct({
    id: ThreadId,
    provider: ThreadSummary.fields.provider,
    ...ModelSettings.fields,
    quota: Schema.optionalKey(Quota),
    editable: Schema.Boolean,
    open: Schema.Boolean,
    unsent: Schema.optionalKey(Schema.Boolean),
    remote: Schema.optionalKey(Schema.Boolean),
    picker: Schema.NullOr(Schema.Array(Schema.String)),
  }),
  model: Schema.Struct({
    search: Schema.String,
    saving: Schema.Number,
    revision: Schema.Number,
    failure: Schema.NullOr(SettingsFailure),
  }),
  message: ThreadModelMenuMessage,
  events: ThreadModelMenuEvents,
  queries: {
    choices: { query: GetNewChat, args: () => ({}) },
    usage: {
      query: GetProviderUsage,
      restore: false,
      dropPrevious: true,
      args: ({ props }) => (props.open && props.editable ? {} : undefined),
    },
  },
})

const menuAccounts = (
  { accounts }: NewChat,
  usage: Parameters<typeof pickerAccounts>[1],
  remote: boolean | undefined,
) => (remote ? [] : pickerAccounts(accounts, usage))

const unsentPick = (
  { account, ...picks }: ModelSettings,
  { provider, imageInput }: Pick<ModelChoice, 'provider' | 'imageInput'>,
) =>
  ThreadModelMenuEvents.PickedUnsent({
    ...picks,
    ...(account && { account }),
    provider,
    imageInput: imageInput === true,
  })

const picked = ThreadModelMenuDef.update('PickedModelSettings', ($, { settings }) => {
  const { choices } = $.queries

  if (!$.props.editable || !AsyncResult.isSuccess(choices)) {
    return $.model
  }

  const { remote } = $.props
  const accounts = menuAccounts(choices.value, $.queries.usage, remote)
  const shown = chosenModel(choices.value.models, $.props, null, accounts)

  const selection = pickedModel(choices.value.models, $.props, shown, settings, accounts)

  if (selection === undefined) {
    return $.model
  }

  const { choice, ...next } = selection

  const saved = {
    ...$.props,
    account: choice?.provider === $.props.provider ? shown.account : ($.props.account ?? null),
  }

  const changed = SettingsField.literals.filter(
    (field) => next[field] !== saved[field] && !(remote && field === 'account'),
  )

  if (choice === undefined || changed.length === 0) {
    return $.model
  }

  if ($.props.unsent === true) {
    return $.evolve({}).emit(unsentPick(next, choice))
  }

  const revision = $.model.revision + 1

  return $.evolve({ saving: (saving) => saving + 1, revision, failure: null })
    .emit(ThreadModelMenuEvents.ChangedSave({ saving: true, failure: null }))
    .run(
      ChangeThreadSettings.make({
        id: $.props.id,
        provider: choice.provider,
        imageInput: choice.imageInput === true,
        ...next,
        changed,
      }).pipe(
        Command.match({
          onSuccess: () => ThreadModelMenuMessage.SettledModelSettings({ revision, failure: null }),
          onFailure: ({ reason }) =>
            ThreadModelMenuMessage.SettledModelSettings({ revision, failure: reason }),
        }),
      ),
    )
})

export const ThreadModelMenuNoDeps = ThreadModelMenuDef.make({
  init: ($) =>
    $.set({ search: '', saving: 0, revision: 0, failure: null }).emit(
      ThreadModelMenuEvents.ChangedSave({ saving: false, failure: null }),
    ),
  update: {
    RequestedOpenMenu: ($) =>
      $.evolve({ search: '' }).emit(ThreadModelMenuEvents.RequestedOpen({ open: true })),
    RequestedCloseMenu: ($) =>
      $.evolve({ search: '' }).emit(ThreadModelMenuEvents.RequestedOpen({ open: false })),
    EditedMenuSearch: ($, { text }) => $.evolve({ search: text }),
    PickedModelSettings: picked,
    SettledModelSettings: ($, { revision, failure }) => {
      const saving = $.model.saving - 1
      const latest = revision === $.model.revision ? failure : $.model.failure

      return $.evolve({ saving, failure: latest }).emit(
        ThreadModelMenuEvents.ChangedSave({ saving: saving > 0, failure: latest }),
      )
    },
  },
  view: (h, model) => {
    const { choices } = h.queries

    if (!AsyncResult.isSuccess(choices)) {
      return modelLabel(h, h.props, h.props.quota)
    }

    const accounts = menuAccounts(choices.value, h.queries.usage, h.props.remote)
    const chosen = chosenModel(choices.value.models, h.props, null, accounts)

    return modelMenu(h, {
      key: 'model',
      models: pickerModels(choices.value.models, h.props.picker),
      accounts,
      chosen,
      summary: modelSummary({ ...chosen, thinking: h.props.thinking }, h.props.provider),
      quota: h.props.quota,
      open: h.props.open && h.props.editable,
      search: model.search,
      disabled: !h.props.editable,
      picked: (settings) => ThreadModelMenuMessage.PickedModelSettings({ settings }),
      requestedOpen: () => ThreadModelMenuMessage.RequestedOpenMenu(),
      requestedClose: () => ThreadModelMenuMessage.RequestedCloseMenu(),
      editedSearch: (text) => ThreadModelMenuMessage.EditedMenuSearch({ text }),
    })
  },
})

export const ThreadModelMenu = ThreadModelMenuNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetNewChat.layer, GetProviderUsage.layer, ChangeThreadSettings.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
