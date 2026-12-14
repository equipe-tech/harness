import { Schema } from 'effect'

import { GitHubSegment } from './github-repositories.ts'
import { FolderPath, ProjectChoice } from './project-folders.ts'

export const RepositoryVisibility = Schema.Literals(['Private', 'Public'])

export type RepositoryVisibility = typeof RepositoryVisibility.Type

export const CreateProject = Schema.Struct({
  name: GitHubSegment,
  location: FolderPath,
  github: Schema.NullOr(
    Schema.Struct({
      login: Schema.optionalKey(Schema.NonEmptyString),
      owner: GitHubSegment,
      visibility: RepositoryVisibility,
    }),
  ),
})

export type CreateProject = typeof CreateProject.Type

export const GitHubRefusal = Schema.Literals(['Taken', 'Forbidden', 'Failed', 'Unanswered'])

export type GitHubRefusal = typeof GitHubRefusal.Type

export const ProjectCreation = Schema.TaggedUnion({
  FolderCreated: { path: Schema.NonEmptyString, shown: Schema.NonEmptyString },
  GitHubCreated: {},
  GitHubFailed: { reason: GitHubRefusal, message: Schema.String },
  Added: { project: ProjectChoice },
})

export type ProjectCreation = typeof ProjectCreation.Type

export const GitHubOrganizations = Schema.Array(GitHubSegment)
