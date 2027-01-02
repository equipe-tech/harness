import type { AgentSession } from '@harness/contracts/agent-session'
import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { icon, providerIcon } from '#components/Icon'

import { ListAgentSessionProjects } from '../../queries/ListAgentSessionProjects.ts'
import { ListAgentSessions } from '../../queries/ListAgentSessions.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { listMessage, ownerSelect } from '../clone-views.ts'
import { dialogButton, projectDialog, ProjectDialogEvents } from '../project-dialog.ts'
import { pushedLabel } from '../repository-list.ts'
import { ImportAgentSession } from '../session-commands.ts'
import {
  chosenProject,
  chosenSession,
  importFailureText,
  importNote,
  listedSessions,
  listStatus,
  projectOptions,
  sessionKey,
  sessionProjects,
} from '../session-list.ts'
import type { SessionQueries } from '../session-list.ts'

const Reason = WorkspaceError.fields.reason

const ImportMessage = UiSchema.TaggedEnum({
  ChangedProjectMenu: { open: Schema.Boolean },
  PickedProject: { path: Schema.String },
  SelectedSession: { key: Schema.String },
  MovedSelection: { step: Schema.Int },
  RequestedImport: { key: Schema.optionalKey(Schema.String) },
  Imported: { id: ThreadId },
  FailedImport: { reason: Reason },
  RequestedClose: {},
})

type Message = typeof ImportMessage.Type

const ImportModel = Schema.Struct({
  project: Schema.NullOr(Schema.String),
  projectMenu: Schema.Boolean,
  selected: Schema.NullOr(Schema.String),
  importing: Schema.Boolean,
  error: Schema.NullOr(Reason),
})

type ImportModel = typeof ImportModel.Type

const queries = {
  projects: { query: ListAgentSessionProjects, restore: false as const, args: () => ({}) },
  sessions: {
    query: ListAgentSessions,
    dropPrevious: true as const,
    restore: false as const,
    args: ({
      model,
      queries: loaded,
    }: {
      readonly model: ImportModel
      readonly queries: Pick<SessionQueries, 'projects'>
    }) => {
      const project = chosenProject(model.project, loaded)

      return project === undefined ? undefined : { project: project.path }
    },
  },
}

const ImportDef = Html.component({
  name: 'ImportSessionDialog',
  model: ImportModel,
  message: ImportMessage,
  events: ProjectDialogEvents,
  queries,
})

const rowId = (index: number) => `import-session-${index}`

const sessionRow = (
  h: Html.H<Message>,
  session: AgentSession,
  index: number,
  selected: boolean,
  scannedAt: number,
) =>
  h.div
    .key(sessionKey(session))
    .class('repository-row')
    .attrs({ role: 'option', 'aria-selected': `${selected}`, id: rowId(index) })
    .on('click', ImportMessage.SelectedSession({ key: sessionKey(session) }))
    .on('dblclick', ImportMessage.RequestedImport({ key: sessionKey(session) }))
    .children(
      h.span
        .class('session-provider')
        .attrs({ role: 'img', 'aria-label': session.provider, title: session.provider })
        .children(providerIcon(h, session.provider)),
      h.span.class('repository-name').children(h.span.class('truncate').children(session.title)),
      session.branch !== null &&
        h.span.class('repository-meta repository-language truncate').children(session.branch),
      h.span
        .class('repository-meta repository-updated')
        .children(pushedLabel(session.lastActiveAt, scannedAt)),
      h.span
        .class('repository-trailing session-trailing')
        .children(
          session.imported
            ? h.span.class('repository-meta').children('Imported')
            : selected && icon(h, 'check'),
        ),
    )

const listKeys = new Map<string, Message>([
  ['ArrowDown', ImportMessage.MovedSelection({ step: 1 })],
  ['ArrowUp', ImportMessage.MovedSelection({ step: -1 })],
  ['Enter', ImportMessage.RequestedImport({})],
])

const sessionList = (
  h: Html.H<Message>,
  loaded: SessionQueries,
  selected: AgentSession | undefined,
) => {
  const sessions = listedSessions(loaded)

  if (sessions.length === 0 || !AsyncResult.isSuccess(loaded.sessions)) {
    const { text, alert } = listStatus(loaded)

    return listMessage(h, text, { alert })
  }

  const { scannedAt } = loaded.sessions.value

  return h.div
    .class('repository-list')
    .attrs({
      role: 'listbox',
      tabindex: '0',
      'aria-label': 'Sessions',
      'aria-activedescendant':
        selected === undefined ? undefined : rowId(sessions.indexOf(selected)),
    })
    .on('keydown', ({ key }) => listKeys.get(key), { preventDefault: true })
    .children(
      sessions.map((session, index) =>
        h.lazy(sessionRow, session, index, session === selected, scannedAt),
      ),
    )
}

const projectField = (h: Html.H<Message>, model: ImportModel, loaded: SessionQueries) => {
  const project = chosenProject(model.project, loaded)

  return (
    project !== undefined &&
    h.div.class('clone-toolbar session-toolbar').children(
      ownerSelect(h, {
        key: 'import-session-project',
        label: 'Project',
        mark: false,
        open: model.projectMenu && !model.importing,
        value: project.path,
        items: projectOptions(sessionProjects(loaded)),
        picked: (path) => ImportMessage.PickedProject({ path }),
        changedOpen: (open) => ImportMessage.ChangedProjectMenu({ open }),
      }),
      h.span.class('dialog-mono muted truncate').children(project.shown),
    )
  )
}

const importLabel = (importing: boolean, session: AgentSession | undefined) => {
  if (importing) {
    return 'Importing…'
  }

  return session?.imported === true ? 'Open thread' : 'Import session'
}

export const ImportSessionDialogNoDeps = ImportDef.make({
  init: () => ({
    project: null,
    projectMenu: false,
    selected: null,
    importing: false,
    error: null,
  }),
  update: {
    ChangedProjectMenu: ($, { open }) => $.evolve({ projectMenu: open }),
    PickedProject: ($, { path }) =>
      $.model.importing
        ? $.model
        : $.evolve({ project: path, projectMenu: false, selected: null, error: null }),
    SelectedSession: ($, { key }) =>
      $.model.importing ? $.model : $.evolve({ selected: key, error: null }),
    MovedSelection: ($, { step }) => {
      const sessions = listedSessions($.queries)
      const selected = chosenSession($.model.selected, $.queries)
      const next = selected && sessions[sessions.indexOf(selected) + step]

      return $.model.importing || next === undefined
        ? $.model
        : $.evolve({ selected: sessionKey(next), error: null })
    },
    RequestedImport: ($, { key }) => {
      const project = chosenProject($.model.project, $.queries)
      const session = chosenSession(key ?? $.model.selected, $.queries)

      if ($.model.importing || project === undefined || session === undefined) {
        return $.model
      }

      return $.evolve({ importing: true, selected: sessionKey(session), error: null }).run(
        ImportAgentSession.make({
          project: project.path,
          provider: session.provider,
          session: session.session,
        }).pipe(
          Command.match({
            onSuccess: ({ id }) => ImportMessage.Imported({ id }),
            onFailure: ({ reason }) => ImportMessage.FailedImport({ reason }),
          }),
        ),
      )
    },
    Imported: ($, { id }) => $.emit(ProjectDialogEvents.Imported({ id })),
    FailedImport: ($, { reason }) => $.evolve({ importing: false, error: reason }),
    RequestedClose: ($) => ($.model.importing ? $.model : $.emit(ProjectDialogEvents.Closed())),
  },
  view: (h, model) => {
    const session = chosenSession(model.selected, h.queries)
    const { importing, error } = model

    return projectDialog(h, {
      key: 'import-session',
      title: 'Import session',
      closed: importing ? undefined : ImportMessage.RequestedClose(),
      body: [projectField(h, model, h.queries), sessionList(h, h.queries, session)],
      status:
        error === null
          ? { text: importNote(session, h.queries), alert: false }
          : { text: importFailureText(error), alert: true },
      actions: [
        dialogButton(h, 'ghost', 'Cancel', ImportMessage.RequestedClose(), importing),
        dialogButton(
          h,
          'primary',
          importLabel(importing, session),
          ImportMessage.RequestedImport({}),
          session === undefined || importing,
        ),
      ],
    })
  },
})

export const ImportSessionDialog = ImportSessionDialogNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      ListAgentSessionProjects.layer,
      ListAgentSessions.layer,
      ImportAgentSession.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)
