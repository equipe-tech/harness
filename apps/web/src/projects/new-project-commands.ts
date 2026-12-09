import { CreateProject, ProjectCreation } from '@harness/contracts/project-creation'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Command } from 'effect/ui'

import { ProjectsTag } from '../workspace/projects-tag.ts'
import { CreateProjectStream } from '../workspace/services/WorkspaceClient.ts'

export class StartProjectCreation extends Command.Service<StartProjectCreation>()(
  'projects/StartProjectCreation',
  {
    args: CreateProject.fields,
    success: ProjectCreation,
    error: WorkspaceError,
    stream: true,
    mode: 'switch',
    invalidates: () => [ProjectsTag],
  },
) {
  static readonly layer = this.toLayer(Effect.map(CreateProjectStream, (create) => create))
}
