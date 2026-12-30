import { Schema } from 'effect'

import { FolderPath, ProjectChoice, ProjectSummary } from './project-folders.ts'

export const GitHubSegment = Schema.String.check(
  Schema.isPattern(/^(?!\.{1,2}$)[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/u),
)

export const GitHubRepository = Schema.Struct({
  owner: GitHubSegment,
  name: GitHubSegment,
  private: Schema.Boolean,
  language: Schema.NullOr(Schema.String),
  pushedAt: Schema.NullOr(Schema.Number),
  project: Schema.NullOr(ProjectSummary),
})

export type GitHubRepository = typeof GitHubRepository.Type

const repositoryParts = Schema.is(Schema.Tuple([GitHubSegment, GitHubSegment]))

export const isGitHubRepositoryPath = (text: string) => repositoryParts(text.split('/'))

export const GitHubRepositoryQuery = Schema.Struct({
  login: Schema.NonEmptyString,
  page: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })),
  search: Schema.String.check(Schema.isMaxLength(201)),
  owner: Schema.optionalKey(GitHubSegment),
})

export type GitHubRepositoryQuery = typeof GitHubRepositoryQuery.Type

export const GitHubLogin = Schema.Struct({ login: Schema.NonEmptyString })

export const GitHubRepositoryRequest = Schema.UndefinedOr(
  Schema.Union([
    GitHubRepositoryQuery,
    Schema.Struct({
      ...GitHubLogin.fields,
      page: Schema.optionalKey(Schema.Never),
      search: Schema.optionalKey(Schema.Never),
      owner: Schema.optionalKey(Schema.Never),
    }),
  ]),
)

export const GitHubRepositoryList = Schema.Struct({
  listedAt: Schema.Number,
  repositories: Schema.Array(GitHubRepository),
  hasMore: Schema.optionalKey(Schema.Boolean),
})

export type GitHubRepositoryList = typeof GitHubRepositoryList.Type

export const GitHubProjectOrigin = Schema.Struct({
  owner: GitHubSegment,
  name: GitHubSegment,
  path: ProjectChoice.fields.path,
})

export type GitHubProjectOrigin = typeof GitHubProjectOrigin.Type

export const CloneRepository = Schema.Struct({
  login: Schema.NonEmptyString,
  owner: GitHubSegment,
  name: GitHubSegment,
  path: FolderPath,
})

export type CloneRepository = typeof CloneRepository.Type

export const CloneProgress = Schema.TaggedUnion({
  Cloning: {
    phase: Schema.String,
    percent: Schema.Int,
    done: Schema.Int,
    total: Schema.Int,
  },
  Failed: { message: Schema.String, left: Schema.Boolean },
  Added: { project: ProjectChoice },
})

export type CloneProgress = typeof CloneProgress.Type
