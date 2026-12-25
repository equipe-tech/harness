import { ProjectSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Query } from 'effect/ui'

import { ProjectsTag } from '../workspace/projects-tag.ts'
import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class ListProjects extends Query.Service<ListProjects>()('projects/ListProjects', {
  args: {},
  success: Schema.Array(ProjectSummary),
  error: WorkspaceError,
  staleTime: '5 seconds',
  tags: [ProjectsTag],
}) {
  static readonly layer = this.toLayer(workspaceCall((client) => () => client.ListProjects()))
}
