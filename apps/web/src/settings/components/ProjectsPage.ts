import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectDefaults, ProjectSummary } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { fieldKeys } from '#components/Input'
import { projectAvatar } from '#components/ProjectAvatar'

import { SetDefaultFolder } from '../../projects/project-commands.ts'
import { projectFailureText } from '../../projects/project-failure.ts'
import { GetProjectDefaults } from '../../queries/GetProjectDefaults.ts'
import { ListProjects } from '../../queries/ListProjects.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { CaptainEntry, ProjectDetail } from './ProjectDetail.ts'

const Reason = WorkspaceError.fields.reason

const ProjectsPageEvents = UiSchema.TaggedEnum({
  OpenedProject: { project: Schema.NullOr(Schema.String) },
  RequestedCaptain: { project: Schema.NonEmptyString },
  OpenedThread: { id: ThreadId },
})

const ProjectChange = Schema.Struct({ path: Schema.String, name: Schema.NullOr(Schema.String) })

const ProjectsPageMessage = UiSchema.TaggedEnum({
  PickedProject: { project: Schema.NullOr(Schema.String) },
  ChangedProject: { change: ProjectChange },
  RefreshedProjects: {},
  EditedFolder: { folder: Schema.String },
  RequestedSave: {},
  SavedFolder: {},
  FailedSave: { reason: Reason },
  ResetFolder: {},
  RequestedCaptain: { project: Schema.NonEmptyString },
  PickedThread: { id: ThreadId },
})

type Message = typeof ProjectsPageMessage.Type

const ProjectsPageModel = Schema.Struct({
  pending: Schema.NullOr(ProjectChange),
  draft: Schema.NullOr(Schema.String),
  saving: Schema.Boolean,
  error: Schema.NullOr(Reason),
})

type ProjectsPageModel = typeof ProjectsPageModel.Type

type ProjectList = AsyncResult.AsyncResult<ReadonlyArray<ProjectSummary>, WorkspaceError>

const currentProjects = (
  projects: ProjectList,
  pending: ProjectsPageModel['pending'],
  selection: string | null,
) => {
  if (!projects.waiting) {
    return projects
  }

  if (pending === null) {
    return selection === null ? AsyncResult.initial(true) : projects
  }

  const { path, name } = pending

  return AsyncResult.map(projects, (rows) =>
    name === null
      ? rows.filter((row) => row.path !== path)
      : rows.map((row) => (row.path === path ? { ...row, name } : row)),
  )
}

const saveFailureText = (reason: WorkspaceError['reason'], host: string) =>
  reason === 'InvalidInput'
    ? `This folder does not exist on ${host}.`
    : projectFailureText(reason, 'Could not save the folder. Try again.')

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
              fieldKeys(
                ProjectsPageMessage.RequestedSave(),
                model.draft === null ? undefined : ProjectsPageMessage.ResetFolder(),
              ),
              { preventDefault: true },
            ),
        ),
      dirty &&
        h.button
          .class(buttonClass({ variant: 'secondary', size: 'xs' }))
          .attr('type', 'button')
          .disabled(!live || model.saving)
          .on('click', ProjectsPageMessage.RequestedSave())
          .children(model.saving ? 'Saving…' : 'Save'),
    ),
  )
}

const statusRow = (h: Html.H<Message>, failed: string | null) =>
  h.li.class('settings-row').children(
    h.span
      .class(failed === null ? 'settings-row-detail' : 'settings-row-error')
      .attr('role', failed === null ? 'status' : 'alert')
      .children(failed ?? 'Loading…'),
  )

const defaultFolder = (
  h: Html.H<Message>,
  model: ProjectsPageModel,
  defaults: AsyncResult.AsyncResult<ProjectDefaults, WorkspaceError>,
  live: boolean,
) => {
  if (!AsyncResult.isSuccess(defaults)) {
    return statusRow(
      h,
      AsyncResult.isFailure(defaults) ? 'Could not read the default folder.' : null,
    )
  }

  return [
    (!defaults.waiting || model.draft !== null) &&
      folderRow(h, model, defaults.value, live && !defaults.waiting),
    defaults.waiting && statusRow(h, null),
  ]
}

const projectRow = (h: Html.H<Message>, project: ProjectSummary) =>
  h.li.key(project.path).children(
    h.button
      .class('settings-row settings-link-row')
      .attrs({ type: 'button', 'aria-label': `${project.name} settings` })
      .on('click', ProjectsPageMessage.PickedProject({ project: project.path }))
      .children(
        projectAvatar(h, project.name),
        h.span
          .class('settings-row-text')
          .children(
            h.span.class('settings-row-title settings-strong truncate').children(project.name),
            h.span.class('settings-row-detail truncate').children(project.shown),
          ),
        icon(h, 'chevronRight'),
      ),
  )

const projectList = (h: Html.H<Message>, projects: ProjectList) => {
  if (!AsyncResult.isSuccess(projects)) {
    return h.ul
      .class('settings-rows')
      .children(
        statusRow(h, AsyncResult.isFailure(projects) ? 'Could not read the projects.' : null),
      )
  }

  return projects.value.length > 0
    ? h.ul.class('settings-rows').children(projects.value.map((project) => projectRow(h, project)))
    : h.div
        .class('settings-rows')
        .children(h.p.class('settings-row settings-row-empty').children('No projects yet.'))
}

const missingProjectText = (projects: ProjectList) => {
  if (projects.waiting) {
    return null
  }

  if (AsyncResult.isFailure(projects)) {
    return 'Could not read the projects.'
  }

  return AsyncResult.isSuccess(projects) ? 'This project is no longer listed.' : null
}

const detailPage = (
  h: Html.H<Message>,
  path: string,
  projects: ProjectList,
  { live, captain }: { readonly live: boolean; readonly captain: typeof CaptainEntry.Type },
) => {
  const project = AsyncResult.isSuccess(projects)
    ? projects.value.find((entry) => entry.path === path)
    : undefined

  return h.div.class('settings-page').children(
    h.div.class('settings-heading').children(
      h.button
        .class(`settings-crumb ${buttonClass({ variant: 'ghost', size: 'xs' })}`)
        .attr('type', 'button')
        .on('click', ProjectsPageMessage.PickedProject({ project: null }))
        .children(icon(h, 'chevronLeft'), 'Projects'),
      h.h1.class('settings-title truncate').children(project?.name ?? ''),
    ),
    project !== undefined &&
      projects.waiting &&
      h.p.class('settings-status').attr('role', 'status').children('Refreshing project…'),
    project === undefined
      ? h.ul.class('settings-rows').children(statusRow(h, missingProjectText(projects)))
      : ProjectDetail(h, {
          key: project.path,
          props: { live, project, captain, refreshing: projects.waiting },
          onEmit: {
            RenamedProject: ({ project: change }) => ProjectsPageMessage.ChangedProject({ change }),
            RemovedProject: () =>
              ProjectsPageMessage.ChangedProject({ change: { path, name: null } }),
            RequestedCaptain: () => ProjectsPageMessage.RequestedCaptain({ project: project.path }),
            OpenedThread: ProjectsPageMessage.PickedThread,
          },
        }),
  )
}

type ProjectInput = {
  readonly props: { readonly project: string | null }
  readonly model: ProjectsPageModel
}

const queries = {
  defaults: {
    query: GetProjectDefaults,
    args: ({ props, model }: ProjectInput) =>
      props.project === null || model.saving ? {} : undefined,
  },
  projects: {
    query: ListProjects,
    args: () => ({}),
    onChange: (result: ProjectList) =>
      result.waiting ? undefined : ProjectsPageMessage.RefreshedProjects(),
  },
}

export const ProjectsPageNoDeps = Html.component({
  name: 'ProjectsPage',
  props: Schema.Struct({
    live: Schema.Boolean,
    project: Schema.NullOr(Schema.String),
    captain: CaptainEntry,
  }),
  model: ProjectsPageModel,
  message: ProjectsPageMessage,
  events: ProjectsPageEvents,
  queries,
}).make({
  init: () => ({ pending: null, draft: null, saving: false, error: null }),
  update: {
    PickedProject: ($, { project }) => $.emit(ProjectsPageEvents.OpenedProject({ project })),
    ChangedProject: ($, { change }) => {
      const next = $.evolve({ pending: $.queries.projects.waiting ? change : null })

      return change.name === null && change.path === $.props.project
        ? next.emit(ProjectsPageEvents.OpenedProject({ project: null }))
        : next
    },
    RefreshedProjects: ($) => $.evolve({ pending: null }),
    EditedFolder: ($, { folder }) => $.evolve({ draft: folder, error: null }),
    RequestedSave: ($) => {
      const { defaults } = $.queries

      if (
        !$.props.live ||
        $.model.saving ||
        defaults.waiting ||
        !AsyncResult.isSuccess(defaults) ||
        !changed($.model, defaults.value)
      ) {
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
    RequestedCaptain: ($, { project }) => $.emit(ProjectsPageEvents.RequestedCaptain({ project })),
    PickedThread: ($, { id }) => $.emit(ProjectsPageEvents.OpenedThread({ id })),
  },
  view: (h, model) => {
    const { defaults } = h.queries
    const projects = currentProjects(h.queries.projects, model.pending, h.props.project)

    if (h.props.project !== null) {
      return detailPage(h, h.props.project, projects, h.props)
    }

    return h.div
      .class('settings-page')
      .children(
        h.h1.class('settings-title').children('Projects'),
        projects.waiting &&
          AsyncResult.isSuccess(projects) &&
          h.p.class('settings-status').attr('role', 'status').children('Refreshing projects…'),
        projectList(h, projects),
        h.ul.class('settings-rows').children(defaultFolder(h, model, defaults, h.props.live)),
      )
  },
})

export const ProjectsPage = ProjectsPageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetProjectDefaults.layer, ListProjects.layer, SetDefaultFolder.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
