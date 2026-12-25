import { CoordinationSettings } from '@harness/contracts/coordination'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetCoordination extends Query.Service<GetCoordination>()('projects/GetCoordination', {
  args: { project: CoordinationSettings.fields.project },
  success: CoordinationSettings,
  error: WorkspaceError,
  staleTime: 0,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.GetCoordination))
}
