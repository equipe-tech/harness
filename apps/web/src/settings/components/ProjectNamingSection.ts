import { FolderPath, ProjectNamingChange } from '@harness/contracts/project-folders'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Switch } from 'effect/ui/kit'

import { UpdateProjectNamingSetting } from '../../projects/project-commands.ts'
import { GetNewChat } from '../../queries/GetNewChat.ts'
import { GetProjectNamingSettings } from '../../queries/GetProjectNamingSettings.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { namingModelRow } from './NamingModelRow.ts'

const SaveStatus = UiSchema.TaggedEnum({
  Idle: {},
  Saving: {},
  Saved: {},
  Failed: { reason: WorkspaceError.fields.reason },
})

const ProjectNamingSectionMessage = UiSchema.TaggedEnum({
  ChangedMenu: { open: Schema.Boolean },
  EditedSettings: { change: ProjectNamingChange },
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
        ProjectNamingSectionMessage.EditedSettings({
          change: { field: 'automaticTitles', value: checked },
        }),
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

const namingFailure = (reason: WorkspaceError['reason']) => {
  switch (reason) {
    case 'ReadOnly':
      return 'This workspace is read-only.'
    case 'NotFound':
      return 'This project is no longer listed.'
    default:
      return 'Could not save naming settings. Try again.'
  }
}

const saveFeedback = (status: typeof SaveStatus.Type, live: boolean, refreshing: boolean) => {
  if (refreshing && (status._tag === 'Idle' || status._tag === 'Saved')) {
    return 'Refreshing naming settings…'
  }

  switch (status._tag) {
    case 'Idle':
      return live ? '' : 'Read-only'
    case 'Saving':
      return 'Saving…'
    case 'Saved':
      return 'Saved'
    case 'Failed':
      return namingFailure(status.reason)
  }
}

const choices = { query: GetNewChat, args: () => ({}) }

const canEdit = (live: boolean, status: typeof SaveStatus.Type, refreshing: boolean) =>
  live && status._tag !== 'Saving' && !refreshing

export const ProjectNamingSectionNoDeps = Html.component({
  name: 'ProjectNamingSection',
  props: Schema.Struct({ live: Schema.Boolean, project: FolderPath }),
  model: Schema.Struct({ open: Schema.Boolean, save: SaveStatus }),
  message: ProjectNamingSectionMessage,
  queries: {
    choices,
    naming: {
      query: GetProjectNamingSettings,
      dropPrevious: true,
      args: ({ props }) => ({ project: props.project }),
    },
  },
}).make({
  init: () => ({ open: false, save: SaveStatus.Idle() }),
  update: {
    ChangedMenu: ($, { open }) => $.evolve({ open }),
    EditedSettings: ($, { change }) => {
      const { naming, choices } = $.queries

      if (
        !$.props.live ||
        $.model.save._tag === 'Saving' ||
        !AsyncResult.isSuccess(naming) ||
        naming.waiting ||
        (change.field === 'namingModel' && choices.waiting)
      ) {
        return $.model
      }

      if ((naming.value[change.field] ?? null) === change.value) {
        return $.evolve({ open: false })
      }

      return $.evolve({ open: false, save: SaveStatus.Saving() }).run(
        UpdateProjectNamingSetting.make({ project: $.props.project, change }).pipe(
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
    const { naming, choices } = h.queries
    const { live } = h.props
    const refreshing = naming.waiting || h.patched.naming
    const disabled = !canEdit(live, model.save, refreshing)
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
            .children(saveFeedback(model.save, live, refreshing && AsyncResult.isSuccess(naming))),
        ),
        AsyncResult.isSuccess(naming)
          ? h.ul.class('settings-rows').children(
              titleRow(h, naming.value.automaticTitles, disabled),
              namingModelRow(h, choices, naming.value.namingModel ?? null, {
                open: model.open,
                disabled: disabled || choices.waiting,
                picked: (namingModel) =>
                  ProjectNamingSectionMessage.EditedSettings({
                    change: { field: 'namingModel', value: namingModel },
                  }),
                changedOpen: (open) => ProjectNamingSectionMessage.ChangedMenu({ open }),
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
      UpdateProjectNamingSetting.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)
