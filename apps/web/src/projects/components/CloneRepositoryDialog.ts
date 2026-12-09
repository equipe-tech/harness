import { Layer } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { GetGitHubStatus } from '../../queries/GetGitHubStatus.ts'
import { GetProjectDefaults } from '../../queries/GetProjectDefaults.ts'
import { InspectProjectTarget } from '../../queries/InspectProjectTarget.ts'
import { ListGitHubRepositories } from '../../queries/ListGitHubRepositories.ts'
import { signInDialog } from '../../settings/components/SignInDialog.ts'
import type { SignInPrompt } from '../../settings/components/SignInDialog.ts'
import { ConnectGitHub } from '../../settings/github-connection.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { RefreshGitHub, StartClone } from '../clone-commands.ts'
import {
  CloneMessage,
  CloneModel,
  cloneFailureText,
  destinationOf,
  initialClone,
  isReady,
  movedSelection,
  usablePath,
  selectedRepository,
} from '../clone-state.ts'
import type { CloneJob, CloneQueries } from '../clone-state.ts'
import { allOwners } from '../clone-views.ts'
import { ProjectDialogEvents } from '../project-dialog.ts'
import { cloneDialog } from './clone-dialog-view.ts'

const queries = {
  github: { query: GetGitHubStatus, args: () => ({}) },
  defaults: { query: GetProjectDefaults, args: () => ({}) },
  repositories: {
    query: ListGitHubRepositories,
    args: ({ queries: loaded }: { readonly queries: Pick<CloneQueries, 'github'> }) =>
      isReady(loaded.github) ? {} : undefined,
  },
  target: {
    query: InspectProjectTarget,
    args: ({
      model,
      queries: loaded,
    }: {
      readonly model: CloneModel
      readonly queries: Pick<CloneQueries, 'defaults' | 'repositories'>
    }) => {
      const repository = selectedRepository(model, loaded.repositories)
      const path = destinationOf(model, loaded.defaults, repository)

      return repository !== undefined && repository.project === null && usablePath(path)
        ? { path }
        : undefined
    },
  },
}

const opened: SignInPrompt = { url: null, code: null, failed: false }

const startSignIn = ConnectGitHub.make().pipe(
  Command.match({
    onSuccess: (event) => CloneMessage.SignInProgressed({ event }),
    onFailure: () => CloneMessage.FailedSignIn(),
  }),
)

const startClone = (job: CloneJob) =>
  StartClone.make({ owner: job.owner, name: job.name, path: job.path }).pipe(
    Command.match({
      onSuccess: (event) => CloneMessage.Progressed({ event }),
      onFailure: ({ reason }) => CloneMessage.FailedClone({ reason }),
    }),
  )

const CloneDef = Html.component({
  name: 'CloneRepositoryDialog',
  model: CloneModel,
  message: CloneMessage,
  events: ProjectDialogEvents,
  queries,
})

export const CloneRepositoryDialogNoDeps = CloneDef.make({
  init: () => initialClone,
  update: {
    PickedOwner: ($, { owner }) =>
      $.evolve({
        owner: owner === allOwners ? null : owner,
        ownerMenu: false,
        selected: null,
        path: null,
      }),
    ChangedOwnerMenu: ($, { open }) => $.evolve({ ownerMenu: open }),
    EditedSearch: ($, { search }) => $.evolve({ search, selected: null, path: null }),
    SelectedRepository: ($, { key }) =>
      key === $.model.selected ? $.model : $.evolve({ selected: key, path: null }),
    MovedSelection: ($, { step }) => {
      const selected = movedSelection($.model, $.queries.repositories, step)

      return selected === $.model.selected ? $.model : $.evolve({ selected, path: null })
    },
    EditedPath: ($, { path }) => $.evolve({ path }),
    RequestedClone: ($) => {
      const repository = selectedRepository($.model, $.queries.repositories)
      const path = destinationOf($.model, $.queries.defaults, repository)
      const { target } = $.queries

      if ($.model.stage !== 'Choosing' || repository === undefined) {
        return $.model
      }

      if (repository.project !== null) {
        const { name, path: project } = repository.project

        return $.emit(ProjectDialogEvents.Added({ project: { name, path: project } }))
      }

      if (
        !usablePath(path) ||
        !AsyncResult.isSuccess(target) ||
        target.waiting ||
        target.value.exists
      ) {
        return $.model
      }

      const job = {
        owner: repository.owner,
        name: repository.name,
        path,
        shown: target.value.shown,
      }

      return $.evolve({ stage: 'Cloning', job, step: null, failure: null }).run(startClone(job))
    },
    RetriedClone: ($) =>
      $.model.job === null
        ? $.model
        : $.evolve({ stage: 'Cloning', step: null, failure: null }).run(startClone($.model.job)),
    Progressed: ($, { event }) => {
      switch (event._tag) {
        case 'Cloning':
          return $.evolve({
            step: {
              phase: event.phase,
              percent: event.percent,
              done: event.done,
              total: event.total,
            },
          })
        case 'Failed':
          return $.evolve({
            stage: 'Failed',
            failure: { message: event.message, left: event.left },
          })
        case 'Added':
          return $.emit(ProjectDialogEvents.Added({ project: event.project }))
      }
    },
    FailedClone: ($, { reason }) =>
      $.model.stage === 'Cloning'
        ? $.evolve({
            stage: 'Failed',
            failure: { message: cloneFailureText(reason), left: null },
          })
        : $.model,
    CancelledClone: ($) =>
      $.evolve({ stage: 'Choosing', job: null, step: null }).run(Command.interrupt(StartClone)),
    ReturnedToList: ($) => $.evolve({ stage: 'Choosing', job: null, step: null, failure: null }),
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
      $.model.stage === 'Cloning' ? $.model : $.emit(ProjectDialogEvents.Closed()),
  },
  view: (h, model) =>
    h.div.class('dialog-host').children(
      cloneDialog(h, model, h.queries),
      signInDialog(h, {
        prompt: model.signIn,
        title: 'Connect GitHub',
        note: 'Open the sign-in page and enter the code to connect GitHub.',
        closed: CloneMessage.ClosedSignIn(),
        retried: CloneMessage.ClickedConnect(),
      }),
    ),
})

export const CloneRepositoryDialog = CloneRepositoryDialogNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GetGitHubStatus.layer,
      GetProjectDefaults.layer,
      ListGitHubRepositories.layer,
      InspectProjectTarget.layer,
      ConnectGitHub.layer,
      StartClone.layer,
      RefreshGitHub.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)
