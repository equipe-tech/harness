import { GitHubSignIn } from '@harness/contracts/github-connection'
import type { GitHubStatus } from '@harness/contracts/github-connection'
import { GitHubSegment } from '@harness/contracts/github-repositories'
import {
  GitHubRefusal,
  ProjectCreation,
  RepositoryVisibility,
} from '@harness/contracts/project-creation'
import { FolderPath } from '@harness/contracts/project-folders'
import { ProjectChoice, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectDefaults, ProjectTarget } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { UiSchema } from 'effect/ui'
import type { Component } from 'effect/ui'

import type { ListGitHubOrganizations } from '../queries/ListGitHubOrganizations.ts'
import { SignInPrompt } from '../settings/components/SignInDialog.ts'
import { invalidAccount, signedInLogin } from './project-github.ts'
import { availableTarget, folderOf } from './project-paths.ts'

const Reason = WorkspaceError.fields.reason

const isName = Schema.is(GitHubSegment)

const isFolderPath = Schema.is(FolderPath)

export const NewProjectMessage = UiSchema.TaggedEnum({
  EditedName: { name: Schema.String },
  EditedLocation: { location: Schema.String },
  ToggledGitHub: { checked: Schema.Boolean },
  PickedOwner: { owner: Schema.String },
  ChangedOwnerMenu: { open: Schema.Boolean },
  PickedVisibility: { visibility: RepositoryVisibility },
  RequestedCreate: {},
  Progressed: { event: ProjectCreation },
  FailedCreate: { reason: Reason },
  RequestedLocalProject: {},
  AddedProject: { project: ProjectChoice },
  FailedAdd: { reason: Reason },
  ReturnedToForm: {},
  RequestedRefresh: {},
  ClickedConnect: {},
  SignInProgressed: { event: GitHubSignIn },
  FailedSignIn: {},
  ClosedSignIn: {},
  RequestedClose: {},
})

export type NewProjectMessage = typeof NewProjectMessage.Type

const GitHubTarget = Schema.Struct({
  login: Schema.NonEmptyString,
  owner: Schema.String,
  visibility: RepositoryVisibility,
})

const NewProjectJob = Schema.Struct({
  name: Schema.String,
  location: Schema.String,
  github: Schema.NullOr(GitHubTarget),
  shown: Schema.String,
  path: Schema.NullOr(Schema.String),
})

export type NewProjectJob = typeof NewProjectJob.Type

export const NewProjectModel = Schema.Struct({
  name: Schema.String,
  location: Schema.NullOr(Schema.String),
  github: Schema.NullOr(Schema.Boolean),
  owner: Schema.NullOr(Schema.String),
  ownerMenu: Schema.Boolean,
  requestedOwners: Schema.Boolean,
  visibility: RepositoryVisibility,
  stage: Schema.Literals(['Editing', 'Creating', 'Refused', 'Unadded']),
  attempt: Schema.Natural,
  adding: Schema.Boolean,
  job: Schema.NullOr(NewProjectJob),
  step: Schema.Literals(['Folder', 'GitHub', 'Project']),
  refusal: Schema.NullOr(Schema.Struct({ reason: GitHubRefusal, message: Schema.String })),
  failure: Schema.NullOr(Schema.String),
  signIn: Schema.NullOr(SignInPrompt),
})

export type NewProjectModel = typeof NewProjectModel.Type

export type NewProjectQueries = {
  readonly github: AsyncResult.AsyncResult<GitHubStatus, WorkspaceError>
  readonly defaults: AsyncResult.AsyncResult<ProjectDefaults, WorkspaceError>
  readonly organizations: ReadonlyArray<Component.KeyedEntry<typeof ListGitHubOrganizations>>
  readonly target: AsyncResult.AsyncResult<ProjectTarget, WorkspaceError>
}

export const locationOf = (
  model: Pick<NewProjectModel, 'location'>,
  defaults: NewProjectQueries['defaults'],
) =>
  model.location ?? (AsyncResult.isSuccess(defaults) ? folderOf(defaults.value.folder) : undefined)

export const nameProblem = (name: string) => {
  const trimmed = name.trim()

  if (trimmed.length > 100) {
    return 'This name is longer than 100 characters. Choose a shorter name.'
  }

  return trimmed === '' || isName(trimmed)
    ? undefined
    : 'Use letters, numbers, dots, dashes, or underscores.'
}

const joinedTarget = (
  model: Pick<NewProjectModel, 'name' | 'location'>,
  defaults: NewProjectQueries['defaults'],
) => {
  const name = model.name.trim()
  const location = locationOf(model, defaults)

  return isName(name) && location !== undefined && location.trim() !== ''
    ? `${folderOf(location.trim())}${name}`
    : undefined
}

export const targetOf = (
  model: Pick<NewProjectModel, 'name' | 'location'>,
  defaults: NewProjectQueries['defaults'],
) => {
  const target = joinedTarget(model, defaults)

  return target !== undefined &&
    isFolderPath(target) &&
    !(model.location === null && defaults.waiting)
    ? target
    : undefined
}

export const targetTooLong = (
  model: Pick<NewProjectModel, 'name' | 'location'>,
  defaults: NewProjectQueries['defaults'],
) => {
  const target = joinedTarget(model, defaults)

  return target !== undefined && !isFolderPath(target)
}

const unverifiedOwnerList = (
  { args, result }: NewProjectQueries['organizations'][number],
  login: string,
) => args.login !== login || invalidAccount(result)

export const ownerOf = (
  model: Pick<NewProjectModel, 'owner'>,
  login: string,
  accounts: NewProjectQueries['organizations'],
) => {
  const account = accounts[0]

  if (account !== undefined && unverifiedOwnerList(account, login)) {
    return undefined
  }

  if (model.owner === null || model.owner === login) {
    return login
  }

  if (account === undefined || account.result.waiting || !AsyncResult.isSuccess(account.result)) {
    return undefined
  }

  return account.result.value.includes(model.owner) ? model.owner : undefined
}

const repositoryTarget = (model: NewProjectModel, queries: NewProjectQueries) => {
  if (model.github === false) {
    return null
  }

  if (!AsyncResult.isSuccess(queries.github) || queries.github.waiting) {
    return undefined
  }

  const login = signedInLogin(queries.github)

  if (login === undefined) {
    return model.github === null ? null : undefined
  }

  const owner = ownerOf(model, login, queries.organizations)

  return owner === undefined ? undefined : { login, owner, visibility: model.visibility }
}

export const creationJob = (
  model: NewProjectModel,
  queries: NewProjectQueries,
): NewProjectJob | undefined => {
  const location = locationOf(model, queries.defaults)
  const target = availableTarget(queries.target)

  if (
    targetOf(model, queries.defaults) === undefined ||
    location === undefined ||
    target === undefined ||
    model.signIn !== null
  ) {
    return undefined
  }

  const github = repositoryTarget(model, queries)

  if (github === undefined) {
    return undefined
  }

  return {
    name: model.name.trim(),
    location: location.trim(),
    github,
    shown: target.shown,
    path: null,
  }
}

export const creationFailureText = (reason: WorkspaceError['reason']) => {
  switch (reason) {
    case 'InvalidAccount':
      return 'The GitHub account changed. Check the owner before creating the project.'
    case 'InvalidInput':
      return 'This folder already exists. Choose another name.'
    case 'ReadOnly':
      return 'This workspace is read-only.'
    case 'Unauthorized':
      return 'Unlock Harness again to create a project.'
    default:
      return 'Harness could not create the project. Try again.'
  }
}

export const initialNewProject: NewProjectModel = {
  name: '',
  location: null,
  github: null,
  owner: null,
  ownerMenu: false,
  requestedOwners: false,
  visibility: 'Private',
  stage: 'Editing',
  attempt: 0,
  adding: false,
  job: null,
  step: 'Folder',
  refusal: null,
  failure: null,
  signIn: null,
}
