import { Layer } from 'effect'
import { Command, Component } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { GetGitHubStatus } from '../../queries/GetGitHubStatus.ts'
import { GetProjectDefaults } from '../../queries/GetProjectDefaults.ts'
import { InspectProjectTarget } from '../../queries/InspectProjectTarget.ts'
import { ListGitHubOrganizations } from '../../queries/ListGitHubOrganizations.ts'
import { signInDialog } from '../../settings/components/SignInDialog.ts'
import type { SignInPrompt } from '../../settings/components/SignInDialog.ts'
import { ConnectGitHub } from '../../settings/github-connection.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { RefreshGitHub } from '../clone-commands.ts'
import { StartProjectCreation } from '../new-project-commands.ts'
import {
  NewProjectMessage,
  NewProjectModel,
  creationFailureText,
  creationJob,
  initialNewProject,
  signedInLogin,
  targetOf,
} from '../new-project-state.ts'
import type { NewProjectJob, NewProjectQueries } from '../new-project-state.ts'
import { AddProject } from '../project-commands.ts'
import { ProjectDialogEvents } from '../project-dialog.ts'
import { addFailureText } from '../project-paths.ts'
import { newProjectDialog } from './new-project-view.ts'

const queries = {
  github: { query: GetGitHubStatus, args: () => ({}) },
  defaults: { query: GetProjectDefaults, args: () => ({}) },
  organizations: {
    query: ListGitHubOrganizations,
    args: ({ queries: loaded }: { readonly queries: Pick<NewProjectQueries, 'github'> }) => {
      const login = signedInLogin(loaded.github)

      return login === undefined ? undefined : { login }
    },
  },
  target: {
    query: InspectProjectTarget,
    args: ({
      model,
      queries: loaded,
    }: {
      readonly model: NewProjectModel
      readonly queries: Pick<NewProjectQueries, 'defaults'>
    }) => {
      const path = targetOf(model, loaded.defaults)

      return path === undefined ? undefined : { path }
    },
  },
}

const opened: SignInPrompt = { url: null, code: null, failed: false }

const startSignIn = ConnectGitHub.make().pipe(
  Command.match({
    onSuccess: (event) => NewProjectMessage.SignInProgressed({ event }),
    onFailure: () => NewProjectMessage.FailedSignIn(),
  }),
)

const startCreation = (job: NewProjectJob) =>
  StartProjectCreation.make({ name: job.name, location: job.location, github: job.github }).pipe(
    Command.match({
      onSuccess: (event) => NewProjectMessage.Progressed({ event }),
      onFailure: ({ reason }) => NewProjectMessage.FailedCreate({ reason }),
    }),
  )

const addLocal = (path: string) =>
  AddProject.make({ path }).pipe(
    Command.match({
      onSuccess: (project) => NewProjectMessage.AddedProject({ project }),
      onFailure: ({ reason }) => NewProjectMessage.FailedAdd({ reason }),
    }),
  )

const NewProjectDef = Html.component({
  name: 'NewProjectDialog',
  model: NewProjectModel,
  message: NewProjectMessage,
  events: ProjectDialogEvents,
  queries,
})

export const NewProjectDialogNoDeps = NewProjectDef.make({
  init: () => initialNewProject,
  update: {
    EditedName: ($, { name }) => $.evolve({ name, failure: null }),
    EditedLocation: ($, { location }) => $.evolve({ location, failure: null }),
    ToggledGitHub: ($, { checked }) => $.evolve({ github: checked }),
    PickedOwner: ($, { owner }) => $.evolve({ owner, ownerMenu: false }),
    ChangedOwnerMenu: ($, { open }) => $.evolve({ ownerMenu: open }),
    PickedVisibility: ($, { visibility }) => $.evolve({ visibility }),
    RequestedCreate: ($) => {
      const job = $.model.stage === 'Editing' ? creationJob($.model, $.queries) : undefined

      return job === undefined
        ? $.model
        : $.evolve({ stage: 'Creating', job, step: 'Folder', refusal: null, failure: null }).run(
            startCreation(job),
          )
    },
    Progressed: ($, { event }) => {
      switch (event._tag) {
        case 'FolderCreated':
          return $.evolve({
            job: (job) => (job === null ? job : { ...job, path: event.path, shown: event.shown }),
            step: $.model.job?.github === null ? 'Project' : 'GitHub',
          })
        case 'GitHubCreated':
          return $.evolve({ step: 'Project' })
        case 'GitHubFailed':
          return $.evolve({
            stage: 'Refused',
            refusal: { reason: event.reason, message: event.message },
          })
        case 'Added':
          return $.emit(ProjectDialogEvents.Added({ project: event.project }))
      }
    },
    FailedCreate: ($, { reason }) => {
      if ($.model.stage !== 'Creating') {
        return $.model
      }

      return $.model.job?.path === null || $.model.job?.path === undefined
        ? $.evolve({ stage: 'Editing', job: null, failure: creationFailureText(reason) })
        : $.evolve({ stage: 'Unadded', failure: addFailureText(reason) })
    },
    RequestedLocalProject: ($) => {
      const path = $.model.job?.path

      return path === null || path === undefined || $.model.adding
        ? $.model
        : $.evolve({ adding: true, failure: null }).run(addLocal(path))
    },
    AddedProject: ($, { project }) =>
      $.model.adding ? $.emit(ProjectDialogEvents.Added({ project })) : $.model,
    FailedAdd: ($, { reason }) => $.evolve({ adding: false, failure: addFailureText(reason) }),
    ReturnedToForm: ($) =>
      $.model.adding || $.model.stage !== 'Refused'
        ? $.model
        : $.evolve({ stage: 'Editing', job: null, refusal: null, failure: null }),
    RequestedRefresh: ($) => $.run(RefreshGitHub.make().pipe(Command.asNoop)),
    ClickedConnect: ($) => $.evolve({ signIn: opened }).run(startSignIn),
    SignInProgressed: ($, { event }) =>
      event._tag === 'SignedIn'
        ? $.evolve({ signIn: null })
        : $.evolve({
            signIn: (prompt) =>
              prompt === null ? prompt : { ...prompt, url: event.url, code: event.code },
          }),
    FailedSignIn: ($) =>
      $.evolve({ signIn: (prompt) => (prompt === null ? prompt : { ...prompt, failed: true }) }),
    ClosedSignIn: ($) => $.evolve({ signIn: null }).run(Command.interrupt(ConnectGitHub)),
    RequestedClose: ($) =>
      $.model.stage === 'Creating' || $.model.adding
        ? $.model
        : $.emit(ProjectDialogEvents.Closed()),
  },
  view: (h, model) =>
    h.div.class('dialog-host').children(
      newProjectDialog(h, model, h.queries),
      signInDialog(h, {
        prompt: model.signIn,
        title: 'Connect GitHub',
        note: 'Open the sign-in page and enter the code to connect GitHub.',
        closed: NewProjectMessage.ClosedSignIn(),
        retried: NewProjectMessage.ClickedConnect(),
      }),
    ),
})

export const NewProjectDialog = NewProjectDialogNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GetGitHubStatus.layer,
      GetProjectDefaults.layer,
      ListGitHubOrganizations.layer,
      InspectProjectTarget.layer,
      ConnectGitHub.layer,
      StartProjectCreation.layer,
      RefreshGitHub.layer,
      AddProject.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)
