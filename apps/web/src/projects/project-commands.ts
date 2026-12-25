import {
  ProjectChoice,
  ProjectDefaults,
  ProjectName,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Command } from 'effect/ui'

import { GetProjectDefaults } from '../queries/GetProjectDefaults.ts'
import { ProjectsTag } from '../workspace/projects-tag.ts'
import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class AddProject extends Command.Service<AddProject>()('projects/AddProject', {
  args: { path: Schema.NonEmptyString },
  success: ProjectChoice,
  error: WorkspaceError,
  invalidates: () => [ProjectsTag],
}) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.AddProject))
}

export class RenameProject extends Command.Service<RenameProject>()('projects/RenameProject', {
  args: { path: Schema.NonEmptyString, name: ProjectName },
  success: ProjectChoice,
  error: WorkspaceError,
  invalidates: () => [ProjectsTag],
}) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.RenameProject))
}

export class RemoveProject extends Command.Service<RemoveProject>()('projects/RemoveProject', {
  args: { path: Schema.NonEmptyString },
  error: WorkspaceError,
  invalidates: () => [ProjectsTag],
}) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.RemoveProject))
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
  static readonly layer = this.toLayer(workspaceCall((client) => client.SetDefaultFolder))
}
