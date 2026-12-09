import { ProjectChoice, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectDefaults, ProjectFolder } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { BrowseFolders } from '../../queries/BrowseFolders.ts'
import { GetProjectDefaults } from '../../queries/GetProjectDefaults.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { folderMeta } from '../folder-meta.ts'
import { AddProject } from '../project-commands.ts'
import { ProjectDialogEvents, projectDialog } from '../project-dialog.ts'
import { addFailureText, folderOf } from '../project-paths.ts'

const Reason = WorkspaceError.fields.reason

const OpenFolderMessage = UiSchema.TaggedEnum({
  EditedPath: { path: Schema.String },
  SelectedFolder: { path: Schema.String },
  EnteredFolder: { path: Schema.String },
  MovedSelection: { step: Schema.Int },
  RequestedAdd: {},
  AddedProject: { project: ProjectChoice },
  FailedAdd: { reason: Reason },
  RequestedClose: {},
})

type Message = typeof OpenFolderMessage.Type

const OpenFolderModel = Schema.Struct({
  path: Schema.NullOr(Schema.String),
  selected: Schema.NullOr(Schema.String),
  adding: Schema.Boolean,
  error: Schema.NullOr(Reason),
})

type OpenFolderModel = typeof OpenFolderModel.Type

type Defaults = AsyncResult.AsyncResult<ProjectDefaults, WorkspaceError>

const typedPath = (model: OpenFolderModel, defaults: Defaults) =>
  model.path ?? (AsyncResult.isSuccess(defaults) ? folderOf(defaults.value.folder) : undefined)

const queries = {
  defaults: { query: GetProjectDefaults, args: () => ({}) },
  folders: {
    query: BrowseFolders,
    args: ({
      model,
      queries: loaded,
    }: {
      readonly model: OpenFolderModel
      readonly queries: { readonly defaults: Defaults }
    }) => {
      const path = typedPath(model, loaded.defaults)

      return path === undefined ? undefined : { path }
    },
  },
}

const listed = (folders: AsyncResult.AsyncResult<ReadonlyArray<ProjectFolder>, WorkspaceError>) =>
  AsyncResult.isSuccess(folders) ? folders.value : undefined

const targetOf = (
  model: OpenFolderModel,
  folders: ReadonlyArray<ProjectFolder>,
  path: string | undefined,
) => {
  const typed = path?.slice(path.lastIndexOf('/') + 1) ?? ''

  return (
    folders.find((folder) => folder.path === model.selected) ??
    (typed === '' ? undefined : (folders.find((folder) => folder.name === typed) ?? folders[0]))
  )
}

const nextFolder = (
  folders: ReadonlyArray<ProjectFolder>,
  target: ProjectFolder | undefined,
  step: number,
) => {
  const index = target === undefined ? (step > 0 ? -1 : folders.length) : folders.indexOf(target)

  return folders[Math.min(Math.max(index + step, 0), folders.length - 1)]
}

const OpenFolderDef = Html.component({
  name: 'OpenFolderDialog',
  model: OpenFolderModel,
  message: OpenFolderMessage,
  events: ProjectDialogEvents,
  queries,
})

const folderId = (folders: ReadonlyArray<ProjectFolder>, folder: ProjectFolder) =>
  `open-folder-${folders.indexOf(folder)}`

const folderRow = (h: Html.H<Message>, id: string, folder: ProjectFolder, selected: boolean) =>
  h.div
    .key(folder.path)
    .class('folder-row')
    .attrs({ role: 'option', 'aria-selected': `${selected}`, id })
    .on('click', OpenFolderMessage.SelectedFolder({ path: folder.path }))
    .on('dblclick', OpenFolderMessage.EnteredFolder({ path: folder.path }))
    .children(
      icon(h, 'folder'),
      h.span.class('truncate').children(folder.name),
      folderMeta(h, folder),
    )

const folderList = (
  h: Html.H<Message>,
  folders: AsyncResult.AsyncResult<ReadonlyArray<ProjectFolder>, WorkspaceError>,
  target: ProjectFolder | undefined,
  noDefault: boolean,
) => {
  const loaded = listed(folders)

  if (noDefault) {
    return h.div
      .class('folder-list folder-list-empty')
      .attr('role', 'alert')
      .children('Could not read the default folder. Type a folder path on the server.')
  }

  if (loaded === undefined) {
    return h.div
      .class('folder-list folder-list-empty')
      .attr('role', AsyncResult.isFailure(folders) ? 'alert' : 'status')
      .children(AsyncResult.isFailure(folders) ? 'Could not read this folder.' : 'Loading folders…')
  }

  if (loaded.length === 0) {
    return h.div.class('folder-list folder-list-empty').children('No folders match this path.')
  }

  return h.div
    .class('folder-list')
    .attrs({ role: 'listbox', 'aria-label': 'Folders', id: 'open-folder-list' })
    .children(
      loaded.map((folder) =>
        folderRow(h, folderId(loaded, folder), folder, folder.path === target?.path),
      ),
    )
}

const pathKey = (
  { key, composing }: { readonly key: string; readonly composing: boolean },
  target: ProjectFolder | undefined,
) => {
  if (composing) {
    return undefined
  }

  switch (key) {
    case 'ArrowDown':
      return OpenFolderMessage.MovedSelection({ step: 1 })
    case 'ArrowUp':
      return OpenFolderMessage.MovedSelection({ step: -1 })
    case 'Enter':
      return OpenFolderMessage.RequestedAdd()
    case 'Tab':
      return target === undefined
        ? undefined
        : OpenFolderMessage.EnteredFolder({ path: target.path })
    default:
      return undefined
  }
}

type PathField = {
  readonly path: string | undefined
  readonly target: ProjectFolder | undefined
  readonly adding: boolean
  readonly host: string | undefined
  readonly folders: ReadonlyArray<ProjectFolder>
}

const pathField = (h: Html.H<Message>, field: PathField) =>
  h.label.class('path-field').children(
    icon(h, 'folder'),
    h.input
      .class('path-input')
      .attrs({
        'aria-label': 'Folder path',
        spellcheck: 'false',
        autocomplete: 'off',
        'aria-controls': 'open-folder-list',
        'aria-activedescendant':
          field.target === undefined ? undefined : folderId(field.folders, field.target),
      })
      .value(field.path ?? '')
      .disabled(field.adding)
      .on('input', ({ value }) => OpenFolderMessage.EditedPath({ path: value }))
      .on('keydown', (key) => pathKey(key, field.target), { preventDefault: true }),
    field.host !== undefined && h.span.class('path-host').children(`on ${field.host}`),
  )

const dialogActions = (h: Html.H<Message>, adding: boolean, target: ProjectFolder | undefined) => [
  h.button
    .class(buttonClass({ variant: 'ghost', size: 'xs' }))
    .attr('type', 'button')
    .disabled(adding)
    .on('click', OpenFolderMessage.RequestedClose())
    .children('Cancel'),
  h.button
    .class(buttonClass({ variant: 'primary', size: 'xs' }))
    .attr('type', 'button')
    .disabled(target === undefined || adding)
    .on('click', OpenFolderMessage.RequestedAdd())
    .children(adding ? 'Adding…' : 'Add project'),
]

export const OpenFolderDialogNoDeps = OpenFolderDef.make({
  init: () => ({ path: null, selected: null, adding: false, error: null }),
  update: {
    EditedPath: ($, { path }) =>
      $.model.adding ? $.model : $.evolve({ path, selected: null, error: null }),
    SelectedFolder: ($, { path }) =>
      $.model.adding ? $.model : $.evolve({ selected: path, error: null }),
    EnteredFolder: ($, { path }) =>
      $.model.adding ? $.model : $.evolve({ path: folderOf(path), selected: null, error: null }),
    MovedSelection: ($, { step }) => {
      if ($.model.adding) {
        return $.model
      }

      const folders = listed($.queries.folders) ?? []
      const target = targetOf($.model, folders, typedPath($.model, $.queries.defaults))
      const next = nextFolder(folders, target, step)

      return next === undefined ? $.model : $.evolve({ selected: next.path })
    },
    RequestedAdd: ($) => {
      const folders = listed($.queries.folders) ?? []
      const target = targetOf($.model, folders, typedPath($.model, $.queries.defaults))

      return $.model.adding || target === undefined
        ? $.model
        : $.evolve({ adding: true, error: null }).run(
            AddProject.make({ path: target.path }).pipe(
              Command.match({
                onSuccess: (project) => OpenFolderMessage.AddedProject({ project }),
                onFailure: ({ reason }) => OpenFolderMessage.FailedAdd({ reason }),
              }),
            ),
          )
    },
    AddedProject: ($, { project }) => $.emit(ProjectDialogEvents.Added({ project })),
    FailedAdd: ($, { reason }) => $.evolve({ adding: false, error: reason }),
    RequestedClose: ($) => ($.model.adding ? $.model : $.emit(ProjectDialogEvents.Closed())),
  },
  view: (h, model) => {
    const { defaults, folders } = h.queries
    const path = typedPath(model, defaults)
    const target = targetOf(model, listed(folders) ?? [], path)

    return projectDialog(h, {
      key: 'open-folder',
      title: 'Open folder',
      description: 'Add a folder on this machine as a project.',
      closed: model.adding ? undefined : OpenFolderMessage.RequestedClose(),
      body: [
        pathField(h, {
          path,
          target,
          adding: model.adding,
          host: AsyncResult.isSuccess(defaults) ? defaults.value.host : undefined,
          folders: listed(folders) ?? [],
        }),
        folderList(h, folders, target, path === undefined && AsyncResult.isFailure(defaults)),
      ],
      status: model.error === null ? undefined : { text: addFailureText(model.error), alert: true },
      actions: dialogActions(h, model.adding, target),
    })
  },
})

export const OpenFolderDialog = OpenFolderDialogNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetProjectDefaults.layer, BrowseFolders.layer, AddProject.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)
