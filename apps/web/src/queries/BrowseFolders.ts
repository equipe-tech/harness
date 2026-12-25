import { ProjectFolder, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Query } from 'effect/ui'

import { ProjectsTag } from '../workspace/projects-tag.ts'
import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class BrowseFolders extends Query.Service<BrowseFolders>()('workspace/BrowseFolders', {
  args: { path: Schema.String },
  success: Schema.Array(ProjectFolder),
  error: WorkspaceError,
  staleTime: '5 seconds',
  idleTimeToLive: '30 seconds',
  tags: [ProjectsTag],
}) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.BrowseFolders))
}
