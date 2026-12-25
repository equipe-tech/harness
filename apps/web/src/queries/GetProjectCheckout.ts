import { ProjectCheckout, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Query } from 'effect/ui'

import { ProjectsTag } from '../workspace/projects-tag.ts'
import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetProjectCheckout extends Query.Service<GetProjectCheckout>()(
  'workspace/GetProjectCheckout',
  {
    args: { project: Schema.NonEmptyString },
    success: ProjectCheckout,
    error: WorkspaceError,
    staleTime: 0,
    tags: [ProjectsTag],
  },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.GetProjectCheckout))
}
