import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectDefaults, ProjectSummary } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { SetDefaultFolder } from '../../projects/project-commands.ts'
import { GetProjectDefaults } from '../../queries/GetProjectDefaults.ts'
import { ListProjects } from '../../queries/ListProjects.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { ProjectDetail } from './ProjectDetail.ts'

const Reason = WorkspaceError.fields.reason

const ProjectsPageEvents = UiSchema.TaggedEnum({
  OpenedProject: { project: Schema.NullOr(Schema.String) },
})

const ProjectsPageMessage = UiSchema.TaggedEnum({
  PickedProject: { project: Schema.NullOr(Schema.String) },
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

const queries = {
  defaults: { query: GetProjectDefaults, args: () => ({}) },
  projects: { query: ListProjects, args: () => ({}) },
}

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

const statusRow = (h: Html.H<Message>, failed: string | null) =>
  h.li.class('settings-row').children(
    h.span
      .class(failed === null ? 'settings-row-detail' : 'settings-row-error')
      .attr('role', failed === null ? 'status' : 'alert')
      .children(failed ?? 'Loading…'),
  )

const projectRow = (h: Html.H<Message>, project: ProjectSummary) =>
  h.li.key(project.path).children(
    h.button
      .class('settings-row settings-link-row')
      .attrs({ type: 'button', 'aria-label': `${project.name} settings` })
      .on('click', ProjectsPageMessage.PickedProject({ project: project.path }))
      .children(
        h.span
          .class('avatar')
          .attr('aria-hidden', 'true')
          .children(project.name.slice(0, 1).toUpperCase()),
        h.span
          .class('settings-row-text')
          .children(
            h.span.class('settings-row-title settings-strong truncate').children(project.name),
            h.span.class('settings-row-detail truncate').children(project.shown),
          ),
        icon(h, 'chevronRight'),
      ),
  )

const projectList = (
  h: Html.H<Message>,
  projects: AsyncResult.AsyncResult<ReadonlyArray<ProjectSummary>, WorkspaceError>,
) => {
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

const missingProjectText = (
  projects: AsyncResult.AsyncResult<ReadonlyArray<ProjectSummary>, WorkspaceError>,
) => {
  if (AsyncResult.isFailure(projects)) {
    return 'Could not read the projects.'
  }

  return AsyncResult.isSuccess(projects) ? 'This project is no longer listed.' : null
}

const detailPage = (
  h: Html.H<Message>,
  path: string,
  projects: AsyncResult.AsyncResult<ReadonlyArray<ProjectSummary>, WorkspaceError>,
  live: boolean,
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
    project === undefined
      ? h.ul.class('settings-rows').children(statusRow(h, missingProjectText(projects)))
      : ProjectDetail(h, {
          key: project.path,
          props: { live, project },
          onEmit: { RemovedProject: () => ProjectsPageMessage.PickedProject({ project: null }) },
        }),
  )
}

const ProjectsPageNoDeps = Html.component({
  name: 'ProjectsPage',
  props: Schema.Struct({ live: Schema.Boolean, project: Schema.NullOr(Schema.String) }),
  model: ProjectsPageModel,
  message: ProjectsPageMessage,
  events: ProjectsPageEvents,
  queries,
}).make({
  init: () => ({ draft: null, saving: false, error: null }),
  update: {
    PickedProject: ($, { project }) => $.emit(ProjectsPageEvents.OpenedProject({ project })),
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
    const { defaults, projects } = h.queries

    if (h.props.project !== null) {
      return detailPage(h, h.props.project, projects, h.props.live)
    }

    return h.div
      .class('settings-page')
      .children(
        h.h1.class('settings-title').children('Projects'),
        projectList(h, projects),
        h.ul
          .class('settings-rows')
          .children(
            AsyncResult.isSuccess(defaults)
              ? folderRow(h, model, defaults.value, h.props.live)
              : statusRow(
                  h,
                  AsyncResult.isFailure(defaults) ? 'Could not read the default folder.' : null,
                ),
          ),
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
