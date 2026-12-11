import { FolderPath, ProjectNamingSettings } from '@harness/contracts/project-folders'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { makeSelect, Switch } from 'effect/ui/kit'

import { SetProjectNamingSettings } from '../../projects/project-commands.ts'
import { GetNewChat } from '../../queries/GetNewChat.ts'
import { GetProjectNamingSettings } from '../../queries/GetProjectNamingSettings.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { namingModelRow } from './NamingModelRow.ts'
import { settingsSelect } from './SettingsSelect.ts'

const { automaticTitles, branchNaming, namingModel } = ProjectNamingSettings.fields
const BranchSelect = makeSelect({ value: branchNaming })

const branchNames = [
  { value: 'message', label: 'First message' },
  { value: 'semantic', label: 'Model suggestion' },
] as const

const SaveStatus = UiSchema.TaggedEnum({
  Idle: {},
  Saving: {},
  Saved: {},
  Failed: { reason: WorkspaceError.fields.reason },
})

const Menu = Schema.NullOr(Schema.Literals(['branch', 'model']))

const ProjectNamingSectionMessage = UiSchema.TaggedEnum({
  ChangedMenu: { menu: Menu },
  EditedSettings: {
    change: Schema.Union([
      Schema.Struct({ automaticTitles }),
      Schema.Struct({ branchNaming }),
      Schema.Struct({ namingModel: Schema.requiredKey(namingModel) }),
    ]),
  },
  SavedSettings: {},
  FailedSave: { reason: WorkspaceError.fields.reason },
})

type H = Html.H<typeof ProjectNamingSectionMessage.Type>

const titleRow = (h: H, checked: boolean, disabled: boolean) =>
  h.li.class('settings-row').children(
    h.div
      .class('settings-row-text')
      .children(
        h.span
          .class('settings-row-title')
          .attr('id', 'automatic-titles')
          .children('Automatic thread titles'),
        h.span
          .class('settings-row-detail')
          .attr('id', 'automatic-titles-detail')
          .children('Ask the model to title new threads from their first message.'),
      ),
    Switch(h, {
      props: { checked, disabled },
      onToggle: ({ checked }) =>
        ProjectNamingSectionMessage.EditedSettings({ change: { automaticTitles: checked } }),
      view: (parts) =>
        parts
          .root(
            h.button.class('switch').attrs({
              type: 'button',
              'aria-labelledby': 'automatic-titles',
              'aria-describedby': 'automatic-titles-detail',
            }),
          )
          .children(parts.thumb(h.span.class('switch-thumb'))),
    }),
  )

const branchRow = (
  h: H,
  value: ProjectNamingSettings['branchNaming'],
  open: boolean,
  disabled: boolean,
) =>
  h.li.class('settings-row').children(
    h.div
      .class('settings-row-text')
      .children(
        h.span.class('settings-row-title').attr('id', 'branch-naming').children('Branch naming'),
        h.span
          .class('settings-row-detail')
          .attr('id', 'branch-naming-detail')
          .children('How to name a new worktree branch when you leave its name blank.'),
      ),
    settingsSelect(h, BranchSelect, {
      key: 'branch-naming',
      labelledBy: 'branch-naming',
      describedBy: 'branch-naming-detail',
      open: open && !disabled,
      disabled,
      value,
      items: branchNames,
      picked: (branchNaming) =>
        ProjectNamingSectionMessage.EditedSettings({ change: { branchNaming } }),
      changedOpen: (open) =>
        ProjectNamingSectionMessage.ChangedMenu({ menu: open ? 'branch' : null }),
    }),
  )

const saveFeedback = (status: typeof SaveStatus.Type, live: boolean) => {
  switch (status._tag) {
    case 'Idle':
      return live ? '' : 'Read-only'
    case 'Saving':
      return 'Saving…'
    case 'Saved':
      return 'Saved'
    case 'Failed':
      switch (status.reason) {
        case 'ReadOnly':
          return 'This workspace is read-only.'
        case 'NotFound':
          return 'This project is no longer listed.'
        default:
          return 'Could not save naming settings. Try again.'
      }
  }
}

const choices = { query: GetNewChat, args: () => ({}) }

export const ProjectNamingSectionNoDeps = Html.component({
  name: 'ProjectNamingSection',
  props: Schema.Struct({ live: Schema.Boolean, project: FolderPath }),
  model: Schema.Struct({ menu: Menu, save: SaveStatus }),
  message: ProjectNamingSectionMessage,
  queries: {
    choices,
    naming: { query: GetProjectNamingSettings, args: ({ props }) => ({ project: props.project }) },
  },
}).make({
  init: () => ({ menu: null, save: SaveStatus.Idle() }),
  update: {
    ChangedMenu: ($, { menu }) => $.evolve({ menu }),
    EditedSettings: ($, { change }) => {
      const { naming } = $.queries

      if (
        !$.props.live ||
        $.model.save._tag === 'Saving' ||
        !AsyncResult.isSuccess(naming) ||
        naming.waiting
      ) {
        return $.model
      }

      const settings = { ...naming.value, ...change }

      if (
        settings.automaticTitles === naming.value.automaticTitles &&
        settings.branchNaming === naming.value.branchNaming &&
        (settings.namingModel ?? null) === (naming.value.namingModel ?? null)
      ) {
        return $.evolve({ menu: null })
      }

      return $.evolve({ menu: null, save: SaveStatus.Saving() }).run(
        SetProjectNamingSettings.make({ project: $.props.project, ...settings }).pipe(
          Command.match({
            onSuccess: () => ProjectNamingSectionMessage.SavedSettings(),
            onFailure: ({ reason }) => ProjectNamingSectionMessage.FailedSave({ reason }),
          }),
        ),
      )
    },
    SavedSettings: ($) => $.evolve({ save: SaveStatus.Saved() }),
    FailedSave: ($, { reason }) => $.evolve({ save: SaveStatus.Failed({ reason }) }),
  },
  view: (h, model) => {
    const { naming } = h.queries
    const { live } = h.props
    const disabled = !live || model.save._tag === 'Saving' || naming.waiting
    const failed = model.save._tag === 'Failed'

    return h.section
      .class('settings-section')
      .attr('aria-labelledby', 'project-naming')
      .children(
        h.div.class('settings-section-header').children(
          h.h2.class('settings-section-title').attr('id', 'project-naming').children('Naming'),
          h.span
            .class(failed ? 'settings-row-error' : 'settings-row-detail')
            .attr('role', failed ? 'alert' : 'status')
            .children(saveFeedback(model.save, live)),
        ),
        AsyncResult.isSuccess(naming)
          ? h.ul.class('settings-rows').children(
              titleRow(h, naming.value.automaticTitles, disabled),
              branchRow(h, naming.value.branchNaming, model.menu === 'branch', disabled),
              namingModelRow(h, h.queries.choices, naming.value.namingModel ?? null, {
                open: model.menu === 'model',
                disabled,
                picked: (namingModel) =>
                  ProjectNamingSectionMessage.EditedSettings({ change: { namingModel } }),
                changedOpen: (open) =>
                  ProjectNamingSectionMessage.ChangedMenu({ menu: open ? 'model' : null }),
              }),
            )
          : AsyncResult.isFailure(naming)
            ? h.p
                .class('settings-row-error')
                .attr('role', 'alert')
                .children('Could not load naming settings. Reopen the project to try again.')
            : h.p
                .class('settings-row-detail')
                .attr('role', 'status')
                .children('Loading naming settings…'),
      )
  },
})

export const ProjectNamingSection = ProjectNamingSectionNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GetNewChat.layer,
      GetProjectNamingSettings.layer,
      SetProjectNamingSettings.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)
