import {
  ProjectChoice,
  projectNameLimit,
  ThreadSummary,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { ProjectSummary } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { AlertDialog } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'

import { RemoveProject, RenameProject } from '../../projects/project-commands.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { CompletionSection } from './CompletionSection.ts'
import { CoordinationSection } from './CoordinationSection.ts'
import { ProjectNamingSection } from './ProjectNamingSection.ts'

const Reason = WorkspaceError.fields.reason

const ProjectDetailMessage = UiSchema.TaggedEnum({
  EditedName: { name: Schema.String },
  RequestedSave: {},
  SavedName: { project: ProjectChoice },
  FailedSave: { reason: Reason },
  ResetName: {},
  OpenedRemoval: {},
  ClosedRemoval: {},
  ConfirmedRemoval: {},
  FailedRemoval: { reason: Reason },
  Removed: {},
})

export const ProjectDetailEvents = UiSchema.TaggedEnum({
  RenamedProject: { project: ProjectChoice },
  RemovedProject: {},
})

type Message = typeof ProjectDetailMessage.Type

const ProjectDetailModel = Schema.Struct({
  draft: Schema.NullOr(Schema.String),
  saving: Schema.Boolean,
  error: Schema.NullOr(Reason),
  removal: Schema.NullOr(Schema.Struct({ removing: Schema.Boolean, error: Schema.NullOr(Reason) })),
})

type ProjectDetailModel = typeof ProjectDetailModel.Type

const ProjectDetailProps = Schema.Struct({
  live: Schema.Boolean,
  threads: Schema.optionalKey(Schema.Array(ThreadSummary)),
  refreshing: Schema.optionalKey(Schema.Boolean),
  project: Schema.Struct({ name: Schema.String, path: Schema.String, shown: Schema.String }),
})

const nextName = (model: ProjectDetailModel, project: Pick<ProjectSummary, 'name'>) => {
  const name = model.draft?.trim() ?? ''

  return name === '' || name === project.name ? null : name
}

const saveFailureText = (reason: WorkspaceError['reason']) => {
  switch (reason) {
    case 'ReadOnly':
      return 'This workspace is read-only.'
    case 'NotFound':
      return 'This project is no longer listed.'
    default:
      return 'Could not save the name. Try again.'
  }
}

const removalFailureText = (reason: WorkspaceError['reason']) => {
  switch (reason) {
    case 'ReadOnly':
      return 'This workspace is read-only.'
    case 'NotFound':
      return 'This project is no longer listed.'
    case 'OpenRun':
      return 'A thread in this project is still running. Stop it first.'
    case 'Busy':
      return 'A chat in this project failed to start. Retry or delete it before removing the project.'
    default:
      return 'Could not remove the project. Try again.'
  }
}

const nameRow = (
  h: Html.H<Message>,
  model: ProjectDetailModel,
  project: ProjectSummary,
  live: boolean,
) =>
  h.li.class('settings-row settings-folder-row').children(
    h.div
      .class('settings-row-text')
      .children(
        h.label.class('settings-row-title').attr('for', 'settings-project-name').children('Name'),
        model.error !== null &&
          h.span
            .class('settings-row-error')
            .attr('role', 'alert')
            .children(saveFailureText(model.error)),
      ),
    h.div.class('settings-row-control').children(
      h.input
        .class('input input-sm')
        .attrs({
          id: 'settings-project-name',
          maxlength: String(projectNameLimit),
          spellcheck: 'false',
          autocomplete: 'off',
          'aria-invalid': model.error === null ? undefined : 'true',
        })
        .value(model.draft ?? project.name)
        .disabled(!live || model.saving)
        .on('input', ({ value }) => ProjectDetailMessage.EditedName({ name: value }))
        .on(
          'keydown',
          ({ key, composing }) => {
            if (composing) {
              return undefined
            }

            if (key === 'Enter') {
              return ProjectDetailMessage.RequestedSave()
            }

            return key === 'Escape' && model.draft !== null
              ? ProjectDetailMessage.ResetName()
              : undefined
          },
          { preventDefault: true },
        ),
      nextName(model, project) !== null &&
        h.button
          .class(buttonClass({ variant: 'secondary', size: 'xs' }))
          .attr('type', 'button')
          .disabled(!live || model.saving)
          .on('click', ProjectDetailMessage.RequestedSave())
          .children(model.saving ? 'Saving…' : 'Save'),
    ),
  )

const folderRow = (h: Html.H<Message>, project: ProjectSummary) =>
  h.li
    .class('settings-row')
    .children(
      h.span.class('settings-row-title').children('Folder'),
      h.span.class('settings-row-detail settings-mono truncate').children(project.shown),
    )

const removeRow = (h: Html.H<Message>, live: boolean) =>
  h.li.class('settings-row').children(
    h.span
      .class('settings-row-text')
      .children(
        h.span.class('settings-row-title').children('Remove project'),
        h.span
          .class('settings-row-detail')
          .children('Hides its threads. Add the folder again to bring them back.'),
      ),
    h.button
      .class(buttonClass({ variant: 'destructive', size: 'xs' }))
      .attr('type', 'button')
      .disabled(!live)
      .on('click', ProjectDetailMessage.OpenedRemoval())
      .children('Remove'),
  )

const removalDialog = (
  h: Html.H<Message>,
  removal: ProjectDetailModel['removal'],
  project: ProjectSummary,
  editable: boolean,
) =>
  AlertDialog(h, {
    key: 'project-removal',
    props: { open: removal !== null },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () =>
        removal?.removing === true ? undefined : ProjectDetailMessage.ClosedRemoval(),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class('dialog-host').children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('dialog-backdrop')),
          dialog.viewport(h.div.class('dialog-viewport')).children(
            dialog.popup(h.div.class('dialog')).children(
              h.div
                .class('dialog-header')
                .children(
                  dialog.title(h.h2.class('dialog-title')).children(`Remove ${project.name}?`),
                  dialog
                    .description(h.p.class('dialog-description'))
                    .children(
                      'Its threads leave the sidebar. The folder stays on disk, and adding it again brings the threads back.',
                    ),
                ),
              h.div
                .class('dialog-body')
                .children(
                  h.dl
                    .class('dialog-facts')
                    .children(
                      h.div
                        .class('dialog-fact')
                        .children(
                          h.dt('Folder'),
                          h.dd.class('dialog-mono truncate').children(project.shown),
                        ),
                    ),
                ),
              h.div.class('dialog-footer').children(
                h.div
                  .class('dialog-status')
                  .children(
                    removal !== null &&
                      removal.error !== null &&
                      h.p.attr('role', 'alert').children(removalFailureText(removal.error)),
                  ),
                h.div.class('dialog-actions').children(
                  dialog
                    .initialFocus(dialog.close(h.button.class(buttonClass({ variant: 'ghost' }))))
                    .disabled(removal?.removing === true)
                    .children('Cancel'),
                  h.button
                    .class(buttonClass({ variant: 'destructive' }))
                    .attrs({ type: 'button', 'aria-busy': `${removal?.removing === true}` })
                    .disabled(!editable || removal?.removing === true)
                    .on('click', ProjectDetailMessage.ConfirmedRemoval())
                    .children('Remove project'),
                ),
              ),
            ),
          ),
        ),
      ),
  })

export const ProjectDetailNoDeps = Html.component({
  name: 'ProjectDetail',
  props: ProjectDetailProps,
  model: ProjectDetailModel,
  message: ProjectDetailMessage,
  events: ProjectDetailEvents,
}).make({
  init: () => ({ draft: null, saving: false, error: null, removal: null }),
  update: {
    EditedName: ($, { name }) => $.evolve({ draft: name, error: null }),
    RequestedSave: ($) => {
      const name = nextName($.model, $.props.project)

      if (!$.props.live || $.props.refreshing || $.model.saving || name === null) {
        return $.model
      }

      return $.evolve({ saving: true, error: null }).run(
        RenameProject.make({ path: $.props.project.path, name }).pipe(
          Command.match({
            onSuccess: (project) => ProjectDetailMessage.SavedName({ project }),
            onFailure: ({ reason }) => ProjectDetailMessage.FailedSave({ reason }),
          }),
        ),
      )
    },
    SavedName: ($, { project }) =>
      $.evolve({ draft: null, saving: false }).emit(
        ProjectDetailEvents.RenamedProject({ project }),
      ),
    FailedSave: ($, { reason }) => $.evolve({ saving: false, error: reason }),
    ResetName: ($) => $.evolve({ draft: null, error: null }),
    OpenedRemoval: ($) =>
      $.props.live && !$.props.refreshing && !$.model.saving
        ? $.evolve({ removal: { removing: false, error: null } })
        : $.model,
    ClosedRemoval: ($) => $.evolve({ removal: null }),
    ConfirmedRemoval: ($) => {
      if (
        !$.props.live ||
        $.props.refreshing ||
        $.model.removal === null ||
        $.model.removal.removing
      ) {
        return $.model
      }

      return $.evolve({ removal: { removing: true, error: null } }).run(
        RemoveProject.make({ path: $.props.project.path }).pipe(
          Command.match({
            onSuccess: () => ProjectDetailMessage.Removed(),
            onFailure: ({ reason }) => ProjectDetailMessage.FailedRemoval({ reason }),
          }),
        ),
      )
    },
    FailedRemoval: ($, { reason }) => $.evolve({ removal: { removing: false, error: reason } }),
    Removed: ($) => $.evolve({ removal: null }).emit(ProjectDetailEvents.RemovedProject()),
  },
  view: (h, model) => {
    const { project, live } = h.props
    const editable = live && !h.props.refreshing

    return h.div.class('settings-section').children(
      h.ul
        .class('settings-rows')
        .children(nameRow(h, model, project, editable), folderRow(h, project)),
      ProjectNamingSection(h, { key: project.path, props: { live, project: project.path } }),
      CompletionSection(h, { key: project.path, props: { live: editable, project: project.path } }),
      CoordinationSection(h, {
        key: project.path,
        props: { project: project.path, live: editable, threads: h.props.threads ?? [] },
      }),
      h.ul.class('settings-rows').children(removeRow(h, editable && !model.saving)),
      removalDialog(h, model.removal, project, editable),
    )
  },
})

export const ProjectDetail = ProjectDetailNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(RenameProject.layer, RemoveProject.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
