import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectDefaults } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { SetDefaultFolder } from '../../projects/project-commands.ts'
import { GetProjectDefaults } from '../../queries/GetProjectDefaults.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'

const Reason = WorkspaceError.fields.reason

const ProjectsPageMessage = UiSchema.TaggedEnum({
  EditedFolder: { folder: Schema.String },
  RequestedSave: {},
  SavedFolder: {},
  FailedSave: { reason: Reason },
  ResetFolder: {},
})

type Message = typeof ProjectsPageMessage.Type

const ProjectsPageModel = Schema.Struct({
  draft: Schema.NullOr(Schema.String),
  saving: Schema.Boolean,
  error: Schema.NullOr(Reason),
})

type ProjectsPageModel = typeof ProjectsPageModel.Type

const queries = { defaults: { query: GetProjectDefaults, args: () => ({}) } }

const saveFailureText = (reason: WorkspaceError['reason'], host: string) => {
  switch (reason) {
    case 'InvalidInput':
      return `This folder does not exist on ${host}.`
    case 'ReadOnly':
      return 'This workspace is read-only.'
    default:
      return 'Could not save the folder. Try again.'
  }
}

const changed = (model: ProjectsPageModel, defaults: ProjectDefaults) =>
  model.draft !== null && model.draft.trim() !== '' && model.draft !== defaults.folder

const folderRow = (
  h: Html.H<Message>,
  model: ProjectsPageModel,
  defaults: ProjectDefaults,
  live: boolean,
) => {
  const dirty = changed(model, defaults)

  return h.li.class('settings-row settings-folder-row').children(
    h.div
      .class('settings-row-text')
      .children(
        h.label
          .class('settings-row-title')
          .attr('for', 'settings-default-folder')
          .children('Default folder'),
        model.error === null
          ? h.span
              .class('settings-row-detail')
              .children(`New projects, clones, and Open folder start here on ${defaults.host}.`)
          : h.span
              .class('settings-row-error')
              .attr('role', 'alert')
              .children(saveFailureText(model.error, defaults.host)),
      ),
    h.div.class('settings-row-control').children(
      h.label
        .class('path-field settings-path-field')
        .attr('aria-invalid', model.error === null ? undefined : 'true')
        .children(
          icon(h, 'folder'),
          h.input
            .class('path-input')
            .attrs({
              id: 'settings-default-folder',
              spellcheck: 'false',
              autocomplete: 'off',
              'aria-invalid': model.error === null ? undefined : 'true',
            })
            .value(model.draft ?? defaults.folder)
            .disabled(!live || model.saving)
            .on('input', ({ value }) => ProjectsPageMessage.EditedFolder({ folder: value }))
            .on(
              'keydown',
              ({ key, composing }) => {
                if (composing) {
                  return undefined
                }

                if (key === 'Enter') {
                  return ProjectsPageMessage.RequestedSave()
                }

                return key === 'Escape' && model.draft !== null
                  ? ProjectsPageMessage.ResetFolder()
                  : undefined
              },
              { preventDefault: true },
            ),
        ),
      dirty &&
        h.button
          .class(buttonClass({ variant: 'secondary', size: 'xs' }))
          .attr('type', 'button')
          .disabled(model.saving)
          .on('click', ProjectsPageMessage.RequestedSave())
          .children(model.saving ? 'Saving…' : 'Save'),
    ),
  )
}

const statusRow = (h: Html.H<Message>, failed: boolean) =>
  h.li.class('settings-row').children(
    h.span
      .class(failed ? 'settings-row-error' : 'settings-row-detail')
      .attr('role', failed ? 'alert' : 'status')
      .children(failed ? 'Could not read the default folder.' : 'Loading…'),
  )

const ProjectsPageNoDeps = Html.component({
  name: 'ProjectsPage',
  props: Schema.Struct({ live: Schema.Boolean }),
  model: ProjectsPageModel,
  message: ProjectsPageMessage,
  queries,
}).make({
  init: () => ({ draft: null, saving: false, error: null }),
  update: {
    EditedFolder: ($, { folder }) => $.evolve({ draft: folder, error: null }),
    RequestedSave: ($) => {
      const { defaults } = $.queries

      if ($.model.saving || !AsyncResult.isSuccess(defaults) || !changed($.model, defaults.value)) {
        return $.model
      }

      return $.evolve({ saving: true, error: null }).run(
        SetDefaultFolder.make({ path: $.model.draft ?? '' }).pipe(
          Command.match({
            onSuccess: () => ProjectsPageMessage.SavedFolder(),
            onFailure: ({ reason }) => ProjectsPageMessage.FailedSave({ reason }),
          }),
        ),
      )
    },
    SavedFolder: ($) => $.evolve({ draft: null, saving: false }),
    FailedSave: ($, { reason }) => $.evolve({ saving: false, error: reason }),
    ResetFolder: ($) => $.evolve({ draft: null, error: null }),
  },
  view: (h, model) => {
    const { defaults } = h.queries

    return h.div
      .class('settings-page')
      .children(
        h.h1.class('settings-title').children('Projects'),
        h.ul
          .class('settings-rows')
          .children(
            AsyncResult.isSuccess(defaults)
              ? folderRow(h, model, defaults.value, h.props.live)
              : statusRow(h, AsyncResult.isFailure(defaults)),
          ),
      )
  },
})

export const ProjectsPage = ProjectsPageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetProjectDefaults.layer, SetDefaultFolder.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
