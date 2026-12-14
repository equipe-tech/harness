import { GitHubRepositoryQuery } from '@harness/contracts/github-repositories'
import { Effect, Layer } from 'effect'
import { Command, Component } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { GetGitHubStatus } from '../../queries/GetGitHubStatus.ts'
import { GetProjectDefaults } from '../../queries/GetProjectDefaults.ts'
import { InspectProjectTarget } from '../../queries/InspectProjectTarget.ts'
import { ListGitHubOrganizations } from '../../queries/ListGitHubOrganizations.ts'
import { ListGitHubRepositories } from '../../queries/ListGitHubRepositories.ts'
import { signInDialog } from '../../settings/components/SignInDialog.ts'
import type { SignInPrompt } from '../../settings/components/SignInDialog.ts'
import { ConnectGitHub } from '../../settings/github-connection.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { CheckProjectOrigin, RefreshGitHub, StartClone } from '../clone-commands.ts'
import {
  CloneMessage,
  CloneModel,
  cloneFailureText,
  cloneJob,
  destinationOf,
  initialClone,
  movedSelection,
  repositorySelection,
  retryJob,
  usablePath,
} from '../clone-state.ts'
import type { CloneJob, CloneQueries } from '../clone-state.ts'
import { allOwners } from '../clone-views.ts'
import { ProjectDialogEvents } from '../project-dialog.ts'
import { accountArgs } from '../project-github.ts'
import { repositoryKey } from '../repository-list.ts'
import {
  couldMatchRepository,
  matchArgs,
  recentArgs,
  repositoryResults,
  searchText,
} from '../repository-search.ts'
import type { RepositoryQueries } from '../repository-search.ts'
import { cloneDialog } from './clone-dialog-view.ts'

type DestinationInput = {
  readonly model: CloneModel
  readonly queries: Pick<CloneQueries, 'defaults'> & RepositoryQueries
}

const destinationArgs = ({ model, queries }: DestinationInput) => {
  const { selected } = repositorySelection(model, queries)
  const path = destinationOf(model, queries.defaults, selected)

  return selected?.project === null && usablePath(path) ? [{ path, attempt: model.attempt }] : []
}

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
      readonly model: CloneModel
      readonly queries: Pick<CloneQueries, 'github'>
    }) =>
      model.stage === 'Choosing' && (model.ownerMenu || model.owner !== null)
        ? accountArgs(loaded.github)
        : [],
  },
  repositories: {
    queryMany: ListGitHubRepositories,
    restore: false as const,
    args: recentArgs,
  },
  matches: {
    queryMany: ListGitHubRepositories,
    restore: false as const,
    debounce: '250 millis' as const,
    args: matchArgs,
    onChange: () => CloneMessage.MatchesChanged(),
  },
  initialTarget: {
    queryMany: InspectProjectTarget,
    restore: false as const,
    args: (input: DestinationInput) => {
      const { model } = input

      if (model.stage === 'Failed' && model.job !== null) {
        return [{ path: model.job.path, attempt: model.attempt }]
      }

      return model.path === null ? destinationArgs(input) : []
    },
  },
  editedTarget: {
    queryMany: InspectProjectTarget,
    restore: false as const,
    debounce: '60 millis' as const,
    args: (input: DestinationInput) => (input.model.path === null ? [] : destinationArgs(input)),
  },
}

const opened: SignInPrompt = { url: null, code: null, failed: false }

const startSignIn = ConnectGitHub.make().pipe(
  Command.match({
    onSuccess: (event) => CloneMessage.SignInProgressed({ event }),
    onFailure: () => CloneMessage.FailedSignIn(),
  }),
)

const startClone = ({ login, owner, name, path }: CloneJob) =>
  StartClone.make({ login, owner, name, path }).pipe(
    Command.match({
      onSuccess: (event) => CloneMessage.Progressed({ event }),
      onFailure: ({ reason }) => CloneMessage.FailedClone({ reason }),
    }),
  )

const RefreshPages = Command.make('projects/RefreshRepositoryPages', { args: {} }, () =>
  ListGitHubRepositories.invalidate().pipe(Effect.as(Component.noop)),
)

const RetryPage = Command.make(
  'projects/RetryRepositoryPage',
  { args: GitHubRepositoryQuery.fields },
  (args) => ListGitHubRepositories.invalidate(args).pipe(Effect.as(Component.noop)),
)

const CloneDef = Html.component({
  name: 'CloneRepositoryDialog',
  model: CloneModel,
  message: CloneMessage,
  events: ProjectDialogEvents,
  queries,
})

const filteredSelection = (
  model: CloneModel,
  queries: RepositoryQueries,
  change: Pick<CloneModel, 'search' | 'owner'>,
) => {
  if (model.owner === change.owner && searchText(model.search) === searchText(change.search)) {
    return change
  }

  const reset = { ...change, matchPages: 1, checkingSelection: false, checkingOrigin: false }
  const key = model.selected

  if (
    key === null ||
    repositoryResults(change, queries).shown.some((row) => repositoryKey(row) === key)
  ) {
    return reset
  }

  return couldMatchRepository(key, change)
    ? { ...reset, checkingSelection: true }
    : { ...reset, selected: null, path: null }
}

export const CloneRepositoryDialogNoDeps = CloneDef.make({
  init: () => initialClone,
  update: {
    PickedOwner: ($, { owner }) => {
      if (owner !== allOwners && !repositoryResults($.model, $.queries).owners.includes(owner)) {
        return $.model
      }

      return $.evolve({
        ...filteredSelection($.model, $.queries, {
          owner: owner === allOwners ? null : owner,
          search: $.model.search,
        }),
        ownerMenu: false,
      })
    },
    ChangedOwnerMenu: ($, { open }) => $.evolve({ ownerMenu: open }),
    MatchesChanged: ($) => {
      if (!$.model.checkingSelection || $.model.stage !== 'Choosing') {
        return $.model
      }

      const { selected, pending, failure, hasMore } = repositorySelection($.model, $.queries)

      if (selected !== undefined) {
        return $.evolve({ checkingSelection: false })
      }

      return pending || failure || hasMore
        ? $.model
        : $.evolve({ checkingSelection: false, selected: null, path: null })
    },
    RetriedPage: ($) => {
      const { failedPage } = repositoryResults($.model, $.queries)

      return failedPage === undefined || $.model.stage !== 'Choosing'
        ? $.model
        : $.run(RetryPage.make(failedPage))
    },
    RequestedMore: ($) => {
      const { hasMore, searching } = repositoryResults($.model, $.queries)

      const current = searching
        ? $.queries.matches.length === $.model.matchPages
        : $.queries.repositories.length === $.model.recentPages

      if (!current || !hasMore || $.model.stage !== 'Choosing') {
        return $.model
      }

      return searching
        ? $.evolve({ matchPages: $.model.matchPages + 1 })
        : $.evolve({ recentPages: $.model.recentPages + 1 })
    },
    EditedSearch: ($, { search }) =>
      $.evolve(filteredSelection($.model, $.queries, { search, owner: $.model.owner })),
    SelectedRepository: ($, { key }) =>
      key === $.model.selected ||
      !repositoryResults($.model, $.queries).shown.some(
        (repository) => repositoryKey(repository) === key,
      )
        ? $.model
        : $.evolve({ selected: key, path: null, checkingSelection: false, checkingOrigin: false }),
    MovedSelection: ($, { step }) => {
      const selected = movedSelection($.model, $.queries, step)

      return selected === $.model.selected
        ? $.model
        : $.evolve({ selected, path: null, checkingSelection: false, checkingOrigin: false })
    },
    EditedPath: ($, { path }) => {
      const { selected } = repositorySelection($.model, $.queries)

      return selected?.project === null && path !== $.model.path
        ? $.evolve({ path, selected: repositoryKey(selected), attempt: $.model.attempt + 1 })
        : $.model
    },
    RequestedClone: ($, { key }) => {
      const { selected: repository } = repositorySelection($.model, $.queries)

      if (
        $.model.stage !== 'Choosing' ||
        repository === undefined ||
        (key !== undefined && key !== repositoryKey(repository))
      ) {
        return $.model
      }

      if (repository.project !== null) {
        const { name, owner, project } = repository
        const { path } = project

        const checked = (matches: boolean) =>
          CloneMessage.CheckedOrigin({ key: repositoryKey(repository), path, matches })

        return $.model.checkingOrigin
          ? $.model
          : $.evolve({ checkingOrigin: true, selected: repositoryKey(repository) }).run(
              CheckProjectOrigin.make({ owner, name, path }).pipe(
                Command.match({ onSuccess: checked, onFailure: () => checked(false) }),
              ),
            )
      }

      const job = cloneJob($.model, $.queries, repository)

      return job === undefined
        ? $.model
        : $.evolve({
            stage: 'Cloning',
            attempt: $.model.attempt + 1,
            job,
            step: null,
            failure: null,
          }).run(startClone(job))
    },
    CheckedOrigin: ($, { key, path, matches }) => {
      if (!$.model.checkingOrigin || $.model.stage !== 'Choosing') {
        return $.model
      }

      const { selected } = repositorySelection($.model, $.queries)
      const done = $.evolve({ checkingOrigin: false })

      if (selected?.project?.path !== path || repositoryKey(selected) !== key) {
        return done
      }

      return matches
        ? done.emit(ProjectDialogEvents.Added({ project: { name: selected.project.name, path } }))
        : done.run(RefreshPages.make({}))
    },
    RequestedTargetCheck: ($) =>
      $.model.stage === 'Cloning' ? $.model : $.evolve({ attempt: $.model.attempt + 1 }),
    RetriedClone: ($) => {
      const job = retryJob($.model, $.queries)

      return job === undefined
        ? $.model
        : $.evolve({
            stage: 'Cloning',
            attempt: $.model.attempt + 1,
            step: null,
            failure: null,
          }).run(startClone(job))
    },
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
    FailedClone: ($, { reason }) => {
      if ($.model.stage !== 'Cloning') {
        return $.model
      }

      const failed = $.evolve({
        stage: 'Failed',
        failure: { message: cloneFailureText(reason), left: null },
      })

      return reason === 'InvalidAccount'
        ? failed.run(RefreshGitHub.make().pipe(Command.asNoop))
        : failed
    },
    CancelledClone: ($) =>
      $.evolve({ stage: 'Choosing', job: null, step: null }).run(Command.interrupt(StartClone)),
    ReturnedToList: ($) => $.evolve({ stage: 'Choosing', job: null, step: null, failure: null }),
    RequestedRefresh: ($) =>
      $.evolve({ recentPages: 1, matchPages: 1, checkingOrigin: false }).run(
        RefreshGitHub.make().pipe(Command.asNoop),
      ),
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
      ListGitHubOrganizations.layer,
      ListGitHubRepositories.layer,
      InspectProjectTarget.layer,
      ConnectGitHub.layer,
      CheckProjectOrigin.layer,
      StartClone.layer,
      RefreshGitHub.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)
