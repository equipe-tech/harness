import { ThreadRuleChange, ThreadRules } from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { GetThreadRules } from '../../queries/GetThreadRules.ts'
import { WorkspaceClient, workspaceCall } from '../../workspace/services/WorkspaceClient.ts'
import { canEditSetting, savedSettingHeader, SettingSave, unloadedSettings } from './SettingSave.ts'
import { settingsSelectRow } from './SettingsSelect.ts'
import { switchRow } from './SwitchRow.ts'

export class UpdateThreadRule extends Command.Service<UpdateThreadRule>()(
  'settings/UpdateThreadRule',
  {
    args: { change: ThreadRuleChange },
    success: ThreadRules,
    error: WorkspaceError,
    optimistic: ({ change }) => [
      GetThreadRules.patch({}, (rules) => ({ ...rules, [change.field]: change.value })),
    ],
    writes: (rules) => [GetThreadRules.set({}, rules)],
  },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.UpdateThreadRule))
}

const ThreadRulesMessage = UiSchema.TaggedEnum({
  ChangedMenu: { open: Schema.Boolean },
  EditedRule: { change: ThreadRuleChange },
  SavedRule: {},
  FailedSave: { reason: WorkspaceError.fields.reason },
})

const InactivitySelect = makeSelect({ value: Schema.String })

const never = 'never'

const inactivityChoices = (saved: number | null) =>
  [null, ...new Set([1, 3, 7, 30, ...(saved === null ? [] : [saved])])]
    .toSorted((left, right) => (left ?? 0) - (right ?? 0))
    .map((days) => ({
      value: days === null ? never : String(days),
      label: days === null ? 'Never' : `After ${days} ${days === 1 ? 'day' : 'days'}`,
    }))

const subject = 'thread rules'

export const ThreadRulesSectionNoDeps = Html.component({
  name: 'ThreadRulesSection',
  props: Schema.Struct({ live: Schema.Boolean }),
  model: Schema.Struct({ open: Schema.Boolean, save: SettingSave }),
  message: ThreadRulesMessage,
  queries: { rules: { query: GetThreadRules, args: () => ({}) } },
}).make({
  init: () => ({ open: false, save: SettingSave.Idle() }),
  update: {
    ChangedMenu: ($, { open }) => $.evolve({ open }),
    EditedRule: ($, { change }) => {
      const { rules } = $.queries

      if (
        !canEditSetting($.props.live, $.model.save, rules.waiting) ||
        !AsyncResult.isSuccess(rules)
      ) {
        return $.model
      }

      if (rules.value[change.field] === change.value) {
        return $.evolve({ open: false })
      }

      return $.evolve({ open: false, save: SettingSave.Saving() }).run(
        UpdateThreadRule.make({ change }).pipe(
          Command.match({
            onSuccess: () => ThreadRulesMessage.SavedRule(),
            onFailure: ({ reason }) => ThreadRulesMessage.FailedSave({ reason }),
          }),
        ),
      )
    },
    SavedRule: ($) => $.evolve({ save: SettingSave.Saved() }),
    FailedSave: ($, { reason }) => $.evolve({ save: SettingSave.Failed({ reason }) }),
  },
  view: (h, { open, save }) => {
    const { rules } = h.queries
    const { live } = h.props
    const refreshing = rules.waiting || h.patched.rules
    const loaded = AsyncResult.isSuccess(rules)
    const disabled = !canEditSetting(live, save, refreshing)

    return h.section
      .class('settings-section')
      .attr('aria-labelledby', 'thread-rules')
      .children(
        savedSettingHeader(h, {
          id: 'thread-rules',
          title: 'Automation',
          subject,
          save,
          live,
          refreshing: refreshing && loaded,
        }),
        loaded
          ? h.div.class('settings-rows').children(
              settingsSelectRow(h, 'Complete inactive threads', InactivitySelect, {
                key: 'inactive-threads',
                detail: 'Pinned threads and threads with unread results or open work stay active.',
                open,
                disabled,
                value:
                  rules.value.inactivityDays === null ? never : String(rules.value.inactivityDays),
                items: inactivityChoices(rules.value.inactivityDays),
                picked: (value) =>
                  ThreadRulesMessage.EditedRule({
                    change: {
                      field: 'inactivityDays',
                      value: value === never ? null : Number(value),
                    },
                  }),
                changedOpen: (next) => ThreadRulesMessage.ChangedMenu({ open: next }),
              }),
              switchRow(h, {
                id: 'complete-on-merge',
                title: 'Complete on merge',
                detail: 'Complete a thread when the pull request you linked to it merges.',
                checked: rules.value.merged,
                disabled,
                toggled: (value) =>
                  ThreadRulesMessage.EditedRule({ change: { field: 'merged', value } }),
              }),
              switchRow(h, {
                id: 'thread-collaboration',
                title: 'Let agents work with other threads',
                detail:
                  'Agents can start and message threads in the same project and read their final answers.',
                checked: rules.value.coordination,
                disabled,
                toggled: (value) =>
                  ThreadRulesMessage.EditedRule({ change: { field: 'coordination', value } }),
              }),
            )
          : unloadedSettings(h, subject, AsyncResult.isFailure(rules)),
      )
  },
})

export const ThreadRulesSection = ThreadRulesSectionNoDeps.pipe(
  Component.provide(
    Layer.merge(GetThreadRules.layer, UpdateThreadRule.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
