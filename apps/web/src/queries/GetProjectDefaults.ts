import { ProjectDefaults, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetProjectDefaults extends Query.Service<GetProjectDefaults>()(
  'projects/GetProjectDefaults',
  {
    args: {},
    success: ProjectDefaults,
    error: WorkspaceError,
    staleTime: '1 minute',
  },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => () => client.GetProjectDefaults()))
}
