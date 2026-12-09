import { GitHubSignIn } from '@harness/contracts/github-connection'
import type { GitHubStatus } from '@harness/contracts/github-connection'
import { CloneProgress } from '@harness/contracts/github-repositories'
import type { GitHubRepository, GitHubRepositoryList } from '@harness/contracts/github-repositories'
import { FolderPath } from '@harness/contracts/project-folders'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectDefaults, ProjectTarget } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { UiSchema } from 'effect/ui'

import { SignInPrompt } from '../settings/components/SignInDialog.ts'
import { folderOf } from './project-paths.ts'
import { repositoryKey, visibleRepositories } from './repository-list.ts'

const Reason = WorkspaceError.fields.reason

export const CloneMessage = UiSchema.TaggedEnum({
  PickedOwner: { owner: Schema.String },
  ChangedOwnerMenu: { open: Schema.Boolean },
  EditedSearch: { search: Schema.String },
  SelectedRepository: { key: Schema.String },
  MovedSelection: { step: Schema.Int },
  EditedPath: { path: Schema.String },
  RequestedClone: {},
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
  job: Schema.NullOr(CloneJob),
  step: Schema.NullOr(CloneStep),
  failure: Schema.NullOr(CloneFailure),
  signIn: Schema.NullOr(SignInPrompt),
})

export type CloneModel = typeof CloneModel.Type

export type CloneQueries = {
  readonly github: AsyncResult.AsyncResult<GitHubStatus, WorkspaceError>
  readonly defaults: AsyncResult.AsyncResult<ProjectDefaults, WorkspaceError>
  readonly repositories: AsyncResult.AsyncResult<GitHubRepositoryList, WorkspaceError>
  readonly target: AsyncResult.AsyncResult<ProjectTarget, WorkspaceError>
}

export const isReady = (github: CloneQueries['github']) =>
  AsyncResult.isSuccess(github) && github.value._tag === 'SignedIn' && github.value.ready

export const shownRepositories = (
  model: Pick<CloneModel, 'owner' | 'search'>,
  repositories: CloneQueries['repositories'],
) =>
  AsyncResult.isSuccess(repositories)
    ? visibleRepositories(repositories.value.repositories, model.owner, model.search)
    : []

export const selectedRepository = (
  model: Pick<CloneModel, 'owner' | 'search' | 'selected'>,
  repositories: CloneQueries['repositories'],
) => {
  const shown = shownRepositories(model, repositories)

  return shown.find((repository) => repositoryKey(repository) === model.selected) ?? shown[0]
}

export const destinationOf = (
  model: Pick<CloneModel, 'path'>,
  defaults: CloneQueries['defaults'],
  repository: GitHubRepository | undefined,
) =>
  model.path ??
  (repository === undefined || !AsyncResult.isSuccess(defaults)
    ? undefined
    : `${folderOf(defaults.value.folder)}${repository.name}`)

const isFolderPath = Schema.is(FolderPath)

export const usablePath = (path: string | undefined): path is string =>
  path !== undefined && path.trim() !== '' && isFolderPath(path)

export const tooLongPath = (path: string | undefined) =>
  path !== undefined && path.trim() !== '' && !isFolderPath(path)

export const cloneFailureText = (reason: WorkspaceError['reason']) => {
  switch (reason) {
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
  const shown = shownRepositories(model, repositories)
  const current = selectedRepository(model, repositories)
  const index = current === undefined ? -1 : shown.indexOf(current)
  const next = shown[Math.min(Math.max(index + step, 0), shown.length - 1)]

  return next === undefined ? model.selected : repositoryKey(next)
}

export const initialClone: CloneModel = {
  owner: null,
  ownerMenu: false,
  search: '',
  selected: null,
  path: null,
  stage: 'Choosing',
  job: null,
  step: null,
  failure: null,
  signIn: null,
}
