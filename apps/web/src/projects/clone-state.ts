import { GitHubSignIn } from '@harness/contracts/github-connection'
import type { GitHubStatus } from '@harness/contracts/github-connection'
import { CloneProgress } from '@harness/contracts/github-repositories'
import type { GitHubRepository } from '@harness/contracts/github-repositories'
import { FolderPath } from '@harness/contracts/project-folders'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectDefaults } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { UiSchema } from 'effect/ui'
import type { Component } from 'effect/ui'

import type { InspectProjectTarget } from '../queries/InspectProjectTarget.ts'
import type { ListGitHubRepositories } from '../queries/ListGitHubRepositories.ts'
import { SignInPrompt } from '../settings/components/SignInDialog.ts'
import { signedInLogin } from './project-github.ts'
import { availableTarget, folderOf } from './project-paths.ts'
import { repositoryKey, visibleRepositories } from './repository-list.ts'

const Reason = WorkspaceError.fields.reason

export const CloneMessage = UiSchema.TaggedEnum({
  PickedOwner: { owner: Schema.String },
  ChangedOwnerMenu: { open: Schema.Boolean },
  EditedSearch: { search: Schema.String },
  SelectedRepository: { key: Schema.String },
  MovedSelection: { step: Schema.Int },
  EditedPath: { path: Schema.String },
  RequestedClone: { key: Schema.optionalKey(Schema.String) },
  RequestedTargetCheck: {},
  RetriedClone: {},
  Progressed: { event: CloneProgress },
  FailedClone: { reason: Reason },
  CancelledClone: {},
  ReturnedToList: {},
  RequestedRefresh: {},
  ClickedConnect: {},
  SignInProgressed: { event: GitHubSignIn },
  FailedSignIn: {},
  ClosedSignIn: {},
  RequestedClose: {},
})

export type CloneMessage = typeof CloneMessage.Type

const CloneJob = Schema.Struct({
  login: Schema.NonEmptyString,
  owner: Schema.String,
  name: Schema.String,
  path: Schema.String,
  shown: Schema.String,
})

export type CloneJob = typeof CloneJob.Type

const CloneStep = Schema.Struct({
  phase: Schema.String,
  percent: Schema.Int,
  done: Schema.Int,
  total: Schema.Int,
})

const CloneFailure = Schema.Struct({
  message: Schema.String,
  left: Schema.NullOr(Schema.Boolean),
})

export type CloneFailure = typeof CloneFailure.Type

export const CloneModel = Schema.Struct({
  owner: Schema.NullOr(Schema.String),
  ownerMenu: Schema.Boolean,
  search: Schema.String,
  selected: Schema.NullOr(Schema.String),
  path: Schema.NullOr(Schema.String),
  stage: Schema.Literals(['Choosing', 'Cloning', 'Failed']),
  attempt: Schema.Natural,
  job: Schema.NullOr(CloneJob),
  step: Schema.NullOr(CloneStep),
  failure: Schema.NullOr(CloneFailure),
  signIn: Schema.NullOr(SignInPrompt),
})

export type CloneModel = typeof CloneModel.Type

export type CloneQueries = {
  readonly github: AsyncResult.AsyncResult<GitHubStatus, WorkspaceError>
  readonly defaults: AsyncResult.AsyncResult<ProjectDefaults, WorkspaceError>
  readonly repositories: Component.KeyedResults<typeof ListGitHubRepositories>
  readonly editedTarget: Component.KeyedResults<typeof InspectProjectTarget>
  readonly initialTarget: Component.KeyedResults<typeof InspectProjectTarget>
}

export const cloneTarget = (queries: CloneQueries) =>
  queries.editedTarget[0]?.result ?? queries.initialTarget[0]?.result ?? AsyncResult.initial()

export const shownRepositories = (
  model: Pick<CloneModel, 'owner' | 'search'>,
  repositories: CloneQueries['repositories'],
) => {
  const list = repositories[0]?.result

  return list !== undefined && AsyncResult.isSuccess(list) && !list.waiting
    ? visibleRepositories(list.value.repositories, model.owner, model.search)
    : []
}

export const repositorySelection = (
  model: Pick<CloneModel, 'owner' | 'search' | 'selected'>,
  repositories: CloneQueries['repositories'],
) => {
  const shown = shownRepositories(model, repositories)

  const active =
    model.selected === null
      ? 0
      : shown.findIndex((repository) => repositoryKey(repository) === model.selected)

  return { shown, selected: shown[active], active }
}

export const destinationOf = (
  model: Pick<CloneModel, 'path'>,
  defaults: CloneQueries['defaults'],
  repository: GitHubRepository | undefined,
) =>
  model.path ??
  (repository === undefined || !AsyncResult.isSuccess(defaults) || defaults.waiting
    ? undefined
    : `${folderOf(defaults.value.folder)}${repository.name}`)

const isFolderPath = Schema.is(FolderPath)

export const usablePath = (path: string | undefined): path is string =>
  path !== undefined && path.trim() !== '' && isFolderPath(path)

export const tooLongPath = (path: string | undefined) =>
  path !== undefined && path.trim() !== '' && !isFolderPath(path)

export const cloneJob = (
  model: CloneModel,
  queries: CloneQueries,
  repository: GitHubRepository | undefined,
): CloneJob | undefined => {
  const target = availableTarget(cloneTarget(queries))
  const path = destinationOf(model, queries.defaults, repository)
  const login = signedInLogin(queries.github)

  return repository?.project === null &&
    target !== undefined &&
    login !== undefined &&
    usablePath(path)
    ? { login, owner: repository.owner, name: repository.name, path, shown: target.shown }
    : undefined
}

export const retryJob = (model: CloneModel, queries: CloneQueries) =>
  model.stage === 'Failed' &&
  model.job !== null &&
  signedInLogin(queries.github) === model.job.login &&
  availableTarget(cloneTarget(queries)) !== undefined
    ? model.job
    : undefined

export const cloneFailureText = (reason: WorkspaceError['reason']) => {
  switch (reason) {
    case 'InvalidAccount':
      return 'The GitHub account changed. Go back and select a repository again'
    case 'InvalidInput':
      return 'This folder already exists'
    case 'ReadOnly':
      return 'This workspace is read-only'
    case 'Unauthorized':
      return 'Unlock Harness again to clone'
    default:
      return 'Harness lost the clone before it finished'
  }
}

export const movedSelection = (
  model: CloneModel,
  repositories: CloneQueries['repositories'],
  step: number,
): string | null => {
  const { shown, active } = repositorySelection(model, repositories)
  const next = shown[Math.min(Math.max(active + step, 0), shown.length - 1)]

  return next === undefined ? model.selected : repositoryKey(next)
}

export const initialClone: CloneModel = {
  owner: null,
  ownerMenu: false,
  search: '',
  selected: null,
  path: null,
  stage: 'Choosing',
  attempt: 0,
  job: null,
  step: null,
  failure: null,
  signIn: null,
}
