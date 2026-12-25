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
  ownerOf,
  targetOf,
} from '../new-project-state.ts'
import type { NewProjectJob, NewProjectQueries } from '../new-project-state.ts'
import { AddProject } from '../project-commands.ts'
import { ProjectDialogEvents } from '../project-dialog.ts'
import { accountArgs, signedInLogin } from '../project-github.ts'
import { addFailureText } from '../project-paths.ts'
import { newProjectDialog } from './new-project-view.ts'

const queries = {
  github: { query: GetGitHubStatus, restore: false as const, args: () => ({}) },
  defaults: { query: GetProjectDefaults, args: () => ({}) },
  organizations: {
    queryMany: ListGitHubOrganizations,
    restore: false as const,
    args: ({
      model,
      queries: loaded,
    }: {
      readonly model: NewProjectModel
      readonly queries: Pick<NewProjectQueries, 'github'>
    }) => {
      const needsOrganizations =
        model.requestedOwners ||
        (model.owner !== null && model.owner !== signedInLogin(loaded.github))

      return model.github !== false && model.stage === 'Editing' && needsOrganizations
        ? accountArgs(loaded.github)
        : []
    },
  },
  target: {
    query: InspectProjectTarget,
    dropPrevious: true as const,
    debounce: '120 millis' as const,
    args: ({
      model,
      queries: loaded,
    }: {
      readonly model: NewProjectModel
      readonly queries: Pick<NewProjectQueries, 'defaults'>
    }) => {
      const path = model.stage === 'Editing' ? targetOf(model, loaded.defaults) : undefined

      return path === undefined ? undefined : { path, attempt: model.attempt }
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
    ToggledGitHub: ($, { checked }) => $.evolve({ github: checked, ownerMenu: false }),
    PickedOwner: ($, { owner }) => {
      const login = signedInLogin($.queries.github)

      return $.model.github === false ||
        login === undefined ||
        ownerOf({ owner }, login, $.queries.organizations) === undefined
        ? $.model
        : $.evolve({ github: true, owner, ownerMenu: false, failure: null })
    },
    ChangedOwnerMenu: ($, { open }) =>
      $.evolve({ ownerMenu: open, requestedOwners: open || $.model.requestedOwners }),
    PickedVisibility: ($, { visibility }) =>
      $.model.github === false || signedInLogin($.queries.github) === undefined
        ? $.model
        : $.evolve({ github: true, visibility }),
    RequestedCreate: ($) => {
      const job = $.model.stage === 'Editing' ? creationJob($.model, $.queries) : undefined

      return job === undefined
        ? $.model
        : $.evolve({
            stage: 'Creating',
            attempt: $.model.attempt + 1,
            job,
            step: 'Folder',
            refusal: null,
            failure: null,
          }).run(startCreation(job))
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

      if (reason === 'InvalidAccount' && $.model.job?.github) {
        return $.evolve({
          stage: 'Editing',
          github: true,
          owner: $.model.job.github.owner,
          job: null,
          failure: creationFailureText(reason),
        }).run(RefreshGitHub.make().pipe(Command.asNoop))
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
        ? $.evolve({ signIn: null, github: $.model.github ?? true })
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
