import { ThreadId } from '@harness/contracts/ids'
import { ProjectSummary } from '@harness/contracts/project-folders'
import { ProjectChoice, projectNameLimit, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { confirmButton, confirmDialog } from '#components/ConfirmDialog'
import { fieldKeys } from '#components/Input'

import { RemoveProject, RenameProject } from '../../projects/project-commands.ts'
import { projectFailureText } from '../../projects/project-failure.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { StandingOrdersField } from './StandingOrdersField.ts'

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
  RequestedCaptain: {},
  PickedCaptain: { id: ThreadId },
})

export const ProjectDetailEvents = UiSchema.TaggedEnum({
  RenamedProject: { project: ProjectChoice },
  RemovedProject: {},
  RequestedCaptain: {},
  OpenedThread: { id: ThreadId },
})

export const CaptainEntry = Schema.NullOr(Schema.Struct({ id: ThreadId, title: Schema.String }))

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
  refreshing: Schema.Boolean,
  project: ProjectSummary,
  captain: CaptainEntry,
})

const nextName = (model: ProjectDetailModel, project: Pick<ProjectSummary, 'name'>) => {
  const name = model.draft?.trim() ?? ''

  return name === '' || name === project.name ? null : name
}

const removalFailureText = (reason: WorkspaceError['reason']) => {
  switch (reason) {
    case 'OpenRun':
      return 'A thread in this project is still running. Stop it first.'
    case 'Busy':
      return 'A chat in this project failed to start. Retry or delete it before removing the project.'
    default:
      return projectFailureText(reason, 'Could not remove the project. Try again.')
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
            .children(projectFailureText(model.error, 'Could not save the name. Try again.')),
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
          fieldKeys(
            ProjectDetailMessage.RequestedSave(),
            model.draft === null ? undefined : ProjectDetailMessage.ResetName(),
          ),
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

const captainRow = (h: Html.H<Message>, captain: typeof CaptainEntry.Type, live: boolean) =>
  h.div.class('settings-row').children(
    h.div.class('settings-row-text').children(
      captain === null
        ? h.span.class('settings-row-title').children('No captain')
        : h.button
            .class('captain-link settings-row-title truncate')
            .attrs({ type: 'button', title: captain.title })
            .on('click', ProjectDetailMessage.PickedCaptain({ id: captain.id }))
            .children(captain.title),
      h.span
        .class('settings-row-detail')
        .children('Plans and delegates the work of this project. It does not edit files.'),
    ),
    h.button
      .class(buttonClass({ variant: 'secondary', size: 'xs' }))
      .attrs({ type: 'button', 'aria-label': captain === null ? 'New captain' : 'Replace captain' })
      .disabled(!live)
      .on('click', ProjectDetailMessage.RequestedCaptain())
      .children(captain === null ? 'New captain' : 'Replace'),
  )

const captainSection = (h: Html.H<Message>, props: typeof ProjectDetailProps.Type) =>
  h.section
    .class('settings-section')
    .attr('aria-labelledby', 'project-captain')
    .children(
      h.h2.class('settings-section-title').attr('id', 'project-captain').children('Captain'),
      h.div.class('settings-rows').children(
        captainRow(h, props.captain, props.live),
        StandingOrdersField(h, {
          key: props.project.path,
          props: { project: props.project.path, live: props.live },
        }),
      ),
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
  confirmDialog(h, {
    key: 'project-removal',
    open: removal !== null,
    closed: removal?.removing === true ? undefined : ProjectDetailMessage.ClosedRemoval(),
    title: `Remove ${project.name}?`,
    description: `Its threads leave the sidebar until you add ${project.shown} again. Files stay on disk.`,
    error: removal?.error && removalFailureText(removal.error),
    cancel: { disabled: removal?.removing === true },
    action: confirmButton(h, {
      label: 'Remove project',
      confirmed: ProjectDetailMessage.ConfirmedRemoval(),
      destructive: true,
      disabled: !editable,
      busy: removal?.removing === true,
    }),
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
    RequestedCaptain: ($) =>
      $.props.live ? $.emit(ProjectDetailEvents.RequestedCaptain()) : $.model,
    PickedCaptain: ($, { id }) => $.emit(ProjectDetailEvents.OpenedThread({ id })),
  },
  view: (h, model) => {
    const { project, live } = h.props
    const editable = live && !h.props.refreshing

    return h.div
      .class('settings-sections')
      .children(
        h.ul
          .class('settings-rows')
          .children(nameRow(h, model, project, editable), folderRow(h, project)),
        captainSection(h, h.props),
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
