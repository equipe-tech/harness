import {
  FolderPath,
  ProjectNamingChange,
  ProjectNamingSettings,
} from '@harness/contracts/project-folders'
import {
  ProjectChoice,
  ProjectDefaults,
  ProjectName,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { GetProjectDefaults } from '../queries/GetProjectDefaults.ts'
import { GetProjectNamingSettings } from '../queries/GetProjectNamingSettings.ts'
import { ProjectsTag } from '../workspace/projects-tag.ts'
import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class AddProject extends Command.Service<AddProject>()('projects/AddProject', {
  args: { path: Schema.NonEmptyString },
  success: ProjectChoice,
  error: WorkspaceError,
  invalidates: () => [ProjectsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return ({ path }) => client.AddProject({ path }).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class RenameProject extends Command.Service<RenameProject>()('projects/RenameProject', {
  args: { path: Schema.NonEmptyString, name: ProjectName },
  success: ProjectChoice,
  error: WorkspaceError,
  invalidates: () => [ProjectsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return ({ path, name }) =>
        client.RenameProject({ path, name }).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class RemoveProject extends Command.Service<RemoveProject>()('projects/RemoveProject', {
  args: { path: Schema.NonEmptyString },
  error: WorkspaceError,
  invalidates: () => [ProjectsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return ({ path }) => client.RemoveProject({ path }).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class UpdateProjectNamingSetting extends Command.Service<UpdateProjectNamingSetting>()(
  'projects/UpdateProjectNamingSetting',
  {
    args: { project: FolderPath, change: ProjectNamingChange },
    success: ProjectNamingSettings,
    error: WorkspaceError,
    optimistic: ({ project, change }) => [
      GetProjectNamingSettings.patch({ project }, (settings) => ({
        ...settings,
        [change.field]: change.value,
      })),
    ],
    writes: (settings, { project }) => [GetProjectNamingSettings.set({ project }, settings)],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (args) =>
        client.UpdateProjectNamingSetting(args).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class SetDefaultFolder extends Command.Service<SetDefaultFolder>()(
  'projects/SetDefaultFolder',
  {
    args: { path: Schema.NonEmptyString },
    success: ProjectDefaults,
    error: WorkspaceError,
    invalidates: () => [GetProjectDefaults],
    writes: (defaults) => [GetProjectDefaults.set({}, defaults)],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return ({ path }) => client.SetDefaultFolder({ path }).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
