import { NamingChange } from '@harness/contracts/project-folders'
import { NamingSettings, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { GetNamingSettings } from '../../queries/GetNamingSettings.ts'
import { GetNewChat } from '../../queries/GetNewChat.ts'
import { WorkspaceClient, workspaceCall } from '../../workspace/services/WorkspaceClient.ts'
import { ModelPreferences } from '../model-preferences.ts'
import { namingModelRow } from './NamingModelRow.ts'
import { canEditSetting, savedSettingHeader, SettingSave, unloadedSettings } from './SettingSave.ts'
import { switchRow } from './SwitchRow.ts'

export class UpdateNamingSetting extends Command.Service<UpdateNamingSetting>()(
  'settings/UpdateNamingSetting',
  {
    args: { change: NamingChange },
    success: NamingSettings,
    error: WorkspaceError,
    optimistic: ({ change }) => [
      GetNamingSettings.patch({}, (settings) => ({ ...settings, [change.field]: change.value })),
    ],
    writes: (settings) => [GetNamingSettings.set({}, settings)],
  },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.UpdateNamingSetting))
}

const NamingSectionMessage = UiSchema.TaggedEnum({
  ChangedMenu: { open: Schema.Boolean },
  EditedSearch: { text: Schema.String },
  EditedSettings: { change: NamingChange },
  SavedSettings: {},
  FailedSave: { reason: WorkspaceError.fields.reason },
})

const subject = 'naming settings'

const choices = { query: GetNewChat, args: () => ({}) }

export const NamingSectionNoDeps = Html.component({
  name: 'NamingSection',
  props: Schema.Struct({ live: Schema.Boolean, picker: ModelPreferences.fields.picker }),
  model: Schema.Struct({ open: Schema.Boolean, search: Schema.String, save: SettingSave }),
  message: NamingSectionMessage,
  queries: {
    choices,
    naming: { query: GetNamingSettings, args: () => ({}) },
  },
}).make({
  init: () => ({ open: false, search: '', save: SettingSave.Idle() }),
  update: {
    ChangedMenu: ($, { open }) => $.evolve({ open, search: '' }),
    EditedSearch: ($, { text }) => $.evolve({ search: text }),
    EditedSettings: ($, { change }) => {
      const { naming, choices } = $.queries

      if (
        !canEditSetting($.props.live, $.model.save, naming.waiting) ||
        !AsyncResult.isSuccess(naming) ||
        (change.field === 'namingModel' && change.value !== null && choices.waiting)
      ) {
        return $.model
      }

      if ((naming.value[change.field] ?? null) === change.value) {
        return $.evolve({ open: false })
      }

      return $.evolve({ open: false, save: SettingSave.Saving() }).run(
        UpdateNamingSetting.make({ change }).pipe(
          Command.match({
            onSuccess: () => NamingSectionMessage.SavedSettings(),
            onFailure: ({ reason }) => NamingSectionMessage.FailedSave({ reason }),
          }),
        ),
      )
    },
    SavedSettings: ($) => $.evolve({ save: SettingSave.Saved() }),
    FailedSave: ($, { reason }) => $.evolve({ save: SettingSave.Failed({ reason }) }),
  },
  view: (h, model) => {
    const { naming, choices } = h.queries
    const { live } = h.props
    const refreshing = naming.waiting || h.patched.naming
    const disabled = !canEditSetting(live, model.save, refreshing)

    return h.section
      .class('settings-section')
      .attr('aria-labelledby', 'naming')
      .children(
        savedSettingHeader(h, {
          id: 'naming',
          title: 'Naming',
          subject,
          save: model.save,
          live,
          refreshing: refreshing && AsyncResult.isSuccess(naming),
        }),
        AsyncResult.isSuccess(naming)
          ? h.div.class('settings-rows').children(
              switchRow(h, {
                id: 'automatic-titles',
                title: 'Automatic thread titles',
                detail: 'Ask the model to title new threads from their first message.',
                checked: naming.value.automaticTitles,
                disabled,
                toggled: (checked) =>
                  NamingSectionMessage.EditedSettings({
                    change: { field: 'automaticTitles', value: checked },
                  }),
              }),
              namingModelRow(h, choices, naming.value.namingModel ?? null, {
                picker: h.props.picker,
                open: model.open,
                search: model.search,
                disabled,
                picked: (namingModel) =>
                  NamingSectionMessage.EditedSettings({
                    change: { field: 'namingModel', value: namingModel },
                  }),
                changedOpen: (open) => NamingSectionMessage.ChangedMenu({ open }),
                editedSearch: (text) => NamingSectionMessage.EditedSearch({ text }),
              }),
            )
          : unloadedSettings(h, subject, AsyncResult.isFailure(naming)),
      )
  },
})

export const NamingSection = NamingSectionNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetNewChat.layer, GetNamingSettings.layer, UpdateNamingSetting.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
