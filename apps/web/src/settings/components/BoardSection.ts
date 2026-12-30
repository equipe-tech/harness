import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { GetBoardSetting } from '../../queries/GetBoardSetting.ts'
import { requireServerSupport, WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { canEditSetting, savedSettingHeader, SettingSave, unloadedSettings } from './SettingSave.ts'
import { switchRow } from './SwitchRow.ts'

class SetBoardSetting extends Command.Service<SetBoardSetting>()('settings/SetBoardSetting', {
  args: { enabled: Schema.Boolean },
  success: Schema.Boolean,
  error: WorkspaceError,
  invalidates: () => [GetBoardSetting.entry({})],
  writes: (enabled) => [GetBoardSetting.set({}, enabled)],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.SetBoardSetting(request)),
    ),
  )
}

const BoardSectionMessage = UiSchema.TaggedEnum({
  ToggledBoard: { enabled: Schema.Boolean },
  SavedBoard: {},
  FailedSave: { reason: WorkspaceError.fields.reason },
})

const BoardSectionNoDeps = Html.component({
  name: 'BoardSection',
  props: Schema.Struct({ live: Schema.Boolean }),
  model: Schema.Struct({ save: SettingSave }),
  message: BoardSectionMessage,
  restore: false,
  queries: {
    setting: {
      query: GetBoardSetting,
      args: ({ props }) => (props.live ? {} : undefined),
      restore: false,
    },
  },
}).make({
  init: () => ({ save: SettingSave.Idle() }),
  update: {
    ToggledBoard: ($, { enabled }) =>
      canEditSetting($.props.live, $.model.save, $.queries.setting.waiting)
        ? $.evolve({ save: SettingSave.Saving() }).run(
            SetBoardSetting.make({ enabled }).pipe(
              Command.match({
                onSuccess: () => BoardSectionMessage.SavedBoard(),
                onFailure: ({ reason }) => BoardSectionMessage.FailedSave({ reason }),
              }),
            ),
          )
        : $.model,
    SavedBoard: ($) => $.evolve({ save: SettingSave.Saved() }),
    FailedSave: ($, { reason }) => $.evolve({ save: SettingSave.Failed({ reason }) }),
  },
  view: (h, { save }) => {
    const { live } = h.props
    const { setting } = h.queries
    const loaded = AsyncResult.isSuccess(setting)

    return h.section
      .class('settings-section')
      .attr('aria-labelledby', 'work-board')
      .children(
        savedSettingHeader(h, {
          id: 'work-board',
          title: 'Board',
          subject: 'the board setting',
          save,
          live,
          refreshing: loaded && setting.waiting,
        }),
        loaded
          ? h.div.class('settings-rows').children(
              switchRow(h, {
                id: 'board-enabled',
                title: 'Show work on a board',
                detail:
                  'Follow the plan of a thread, its workers and its questions beside the chat.',
                checked: setting.value,
                disabled: !canEditSetting(live, save, setting.waiting),
                toggled: (enabled) => BoardSectionMessage.ToggledBoard({ enabled }),
              }),
            )
          : unloadedSettings(h, 'the board setting', AsyncResult.isFailure(setting)),
      )
  },
})

export const BoardSection = BoardSectionNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetBoardSetting.layer, SetBoardSetting.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
